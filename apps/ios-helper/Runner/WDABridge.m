#import "WDABridge.h"

#import <UIKit/UIKit.h>
@import UniformTypeIdentifiers;

#import "FBConfiguration.h"
#import "FBImageProcessor.h"
#import "FBPasteboard.h"
#import "FBScreen.h"
#import "FBScreenshot.h"
#import "FBXCAXClientProxy.h"
#import "FBXCAccessibilityElement.h"
#import "FBXCElementSnapshot.h"
#import "FBXCTestDaemonsProxy.h"
#import "XCAXClient_iOS+FBSnapshotReqParams.h"
#import "XCPointerEventPath.h"
#import "XCSynthesizedEventRecord.h"
#import "XCTestPrivateSymbols.h"
#import "XCUIApplication.h"
#import "XCUIApplication+FBHelpers.h"
#import "XCUIApplication+FBTouchAction.h"
#import "XCUIDevice.h"
#import "XCUIDevice+FBHelpers.h"
#import "XCUIElement.h"
#import "XCUIElement+FBTyping.h"
#import "XCUIScreen.h"

static NSString *const TEASpringBoardBundleId = @"com.apple.springboard";
static NSString *const TEAContactsAlertBundleId = @"com.apple.ContactsUI.LimitedAccessPromptView";
static NSString *const TEAWDAErrorDomain = @"dev.tea.helper.wda";
static const NSTimeInterval TEAReadinessProbeTimeoutSec = 0.35;
static const NSTimeInterval TEAAppStateLookupTimeoutSec = 0.5;
static const NSUInteger TEADefaultTypingSpeed = 30;

typedef NS_ENUM(NSInteger, TEAWDAErrorCode) {
  TEAWDAErrorCodeElementNotActive = 2,
  TEAWDAErrorCodeSnapshotTimeout = 3,
  TEAWDAErrorCodeSnapshotNil = 4,
  TEAWDAErrorCodeSpringBoardUnavailable = 5,
  TEAWDAErrorCodeSpringBoardTimeout = 6,
  TEAWDAErrorCodeSpringBoardNil = 7,
  TEAWDAErrorCodeClipboardEncode = 8,
  TEAWDAErrorCodeTerminateTimeout = 9,
  TEAWDAErrorCodeSpringBoardFrameTimeout = 10,
  TEAWDAErrorCodeSpringBoardInvalidFrame = 11,
  TEAWDAErrorCodeImageProcessingFailed = 12,
  TEAWDAErrorCodeTerminateFailed = 13,
  TEAWDAErrorCodeInvalidArgument = 14,
};

// In-memory cache of PID -> bundleId already confirmed accessibility-ready.
// Avoids repeated shallow AX probes for pre-existing apps that were already running
// before TeaHelper started (and therefore missed initial kAXLoadedNotification).
static NSLock *TEAReadyPIDLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    lock = [[NSLock alloc] init];
  });
  return lock;
}

static NSMutableDictionary<NSNumber *, NSString *> *TEAReadyPIDCache(void)
{
  static NSMutableDictionary<NSNumber *, NSString *> *cache = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    cache = [NSMutableDictionary dictionary];
  });
  return cache;
}

static BOOL TEAIsPIDCachedReady(pid_t pid, NSString *bundleId)
{
  if (pid <= 0 || bundleId.length == 0) {
    return NO;
  }
  NSLock *lock = TEAReadyPIDLock();
  [lock lock];
  NSString *cachedBundleId = TEAReadyPIDCache()[@(pid)];
  [lock unlock];
  return [cachedBundleId isEqualToString:bundleId];
}

static void TEAMarkPIDReady(pid_t pid, NSString *bundleId)
{
  if (pid <= 0 || bundleId.length == 0) {
    return;
  }
  NSLock *lock = TEAReadyPIDLock();
  [lock lock];
  TEAReadyPIDCache()[@(pid)] = [bundleId copy];
  [lock unlock];
}

static void TEAEvictReadyCacheForBundleId(NSString *bundleId)
{
  if (bundleId.length == 0) {
    return;
  }
  NSLock *lock = TEAReadyPIDLock();
  [lock lock];
  NSMutableDictionary<NSNumber *, NSString *> *cache = TEAReadyPIDCache();
  NSMutableArray<NSNumber *> *keysToRemove = [NSMutableArray array];
  [cache enumerateKeysAndObjectsUsingBlock:^(NSNumber *key, NSString *val, BOOL *stop) {
    if ([val isEqualToString:bundleId]) {
      [keysToRemove addObject:key];
    }
  }];
  [cache removeObjectsForKeys:keysToRemove];
  [lock unlock];
}

static NSError *TEAMakeWDAError(NSInteger code, NSString *message)
{
  return [NSError errorWithDomain:TEAWDAErrorDomain
                             code:code
                         userInfo:@{NSLocalizedDescriptionKey: message ?: @"Unknown WDA bridge error."}];
}

static BOOL TEAErrorIsAXServerNotFound(NSError * _Nullable err)
{
  NSError *current = err;
  NSUInteger depth = 0;
  while (current != nil && depth < 8) {
    NSString *desc = current.localizedDescription;
    if (desc.length > 0 &&
        [desc rangeOfString:@"kAXErrorServerNotFound" options:NSCaseInsensitiveSearch].location != NSNotFound) {
      return YES;
    }
    id underlying = current.userInfo[NSUnderlyingErrorKey];
    current = [underlying isKindOfClass:NSError.class] ? (NSError *)underlying : nil;
    depth += 1;
  }
  return NO;
}

static BOOL TEAIsIgnoredHelperBundleId(NSString * _Nullable bundleId)
{
  if (bundleId == nil) {
    return YES;
  }
  NSString *lowered = [[bundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] lowercaseString];
  if (lowered.length == 0 || [lowered isEqualToString:@"unknown"]) {
    return YES;
  }
  if ([lowered isEqualToString:@"com.apple.inputui"]) {
    return YES;
  }
  if ([lowered isEqualToString:@"dev.tea.helper"] || [lowered hasPrefix:@"dev.tea.helper."]) {
    return YES;
  }
  if ([lowered isEqualToString:@"dev.tea.ioshelper"] || [lowered hasPrefix:@"dev.tea.ioshelper."]) {
    return YES;
  }
  if ([lowered hasSuffix:@".xctrunner"]) {
    return YES;
  }
  NSString *mainBundleId = NSBundle.mainBundle.bundleIdentifier.lowercaseString;
  if (mainBundleId.length > 0 && [lowered isEqualToString:mainBundleId]) {
    return YES;
  }
  return NO;
}

static BOOL TEAIsExternalSystemAlertBundleId(NSString * _Nullable bundleId)
{
  return bundleId != nil && [bundleId isEqualToString:TEAContactsAlertBundleId];
}

/// Resolves the full set of scalar AX attributes required by `SnapshotEngine.convertSnapshot`
/// (standard hierarchy attributes plus cross-process offset and keyboard focus attributes).
/// IMPORTANT: Never include array-valued attributes such as `XC_kAXXCAttributeChildren` in
/// `attributes` — `XCElementSnapshot.additionalAttributes` NSSecureCoding only allows
/// `{NSNumber, NSString, NSDictionary, NSValue}`, so requesting `Children` as an attribute
/// crashes XPC reply decoding. Hierarchy children are returned automatically via `inDepth:YES`.
static NSArray<NSString *> *TEASnapshotAttributes(void)
{
  static NSArray<NSString *> *cachedAttributes = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    NSMutableOrderedSet<NSString *> *merged = [NSMutableOrderedSet orderedSet];

    NSArray<NSString *> *wdaStandard = FBStandardAttributeNames();
    for (id item in wdaStandard) {
      if ([item isKindOfClass:NSString.class]) {
        [merged addObject:(NSString *)item];
      }
    }

    Class snapshotClass = NSClassFromString(@"XCElementSnapshot");

    // Ensure scalar cross-process offset and traits (for hasKeyboardFocus) are included
    // if not already in Apple's default sanitized standard attribute set.
    NSArray<NSString *> *explicitScalarAttrs = @[
      FB_XCAXAVisibleFrameAttributeName,
      @"XC_kAXXCAttributeWindowContextId",
      @"XC_kAXXCAttributeIsRemoteElement",
      @"XC_kAXXCAttributeTraits",
    ];
    for (NSString *attr in explicitScalarAttrs) {
      [merged addObject:attr];
    }

    NSArray<NSString *> *resolved = merged.array.copy;
    if ([snapshotClass respondsToSelector:@selector(sanitizedElementSnapshotHierarchyAttributesForAttributes:isMacOS:)]) {
      NSArray<NSString *> *sanitized =
        [snapshotClass sanitizedElementSnapshotHierarchyAttributesForAttributes:merged.array isMacOS:NO];
      if (sanitized.count > 0) {
        resolved = sanitized;
      }
    }
    cachedAttributes = resolved.copy;

    NSLog(@"[TeaHelper] Resolved %lu snapshot AX attributes via WDA/XCElementSnapshot",
          (unsigned long)cachedAttributes.count);
  });
  return cachedAttributes;
}

/// Resolves active AX elements paired with `(bundleId, pid, axElement)` using WDA's
/// `FBXCAXClientProxy.sharedClient.activeApplications` and `XCUIApplication.fb_appsInfoWithAxElements:`.
static NSArray<NSDictionary<NSString *, id> *> *TEAResolveActiveAxEntries(void)
{
  FBXCAXClientProxy *axProxy = FBXCAXClientProxy.sharedClient;
  NSArray<id<FBXCAccessibilityElement>> *axElements = [axProxy activeApplications] ?: @[];
  NSArray<NSDictionary<NSString *, id> *> *rawInfos =
    axElements.count > 0 ? [XCUIApplication fb_appsInfoWithAxElements:axElements] : @[];

  NSMutableArray<NSDictionary<NSString *, id> *> *entries = [NSMutableArray arrayWithCapacity:axElements.count];
  NSUInteger count = MIN(axElements.count, rawInfos.count);
  for (NSUInteger i = 0; i < count; i++) {
    id<FBXCAccessibilityElement> axEl = axElements[i];
    NSDictionary<NSString *, id> *info = rawInfos[i];
    pid_t pid = (pid_t)[info[@"pid"] intValue];
    if (pid <= 0) {
      pid = axEl.processIdentifier;
    }
    NSString *bundleId = [info[@"bundleId"] isKindOfClass:NSString.class] ? info[@"bundleId"] : nil;
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) {
      XCUIApplication *monitored = pid > 0 ? [axProxy monitoredApplicationWithProcessIdentifier:pid] : nil;
      if (monitored.bundleID.length > 0) {
        bundleId = monitored.bundleID;
      }
    }
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) {
      continue;
    }
    [entries addObject:@{
      @"bundleId": bundleId,
      @"pid": @(pid),
      @"axElement": axEl,
    }];
  }
  return entries;
}

static XCUIApplicationState TEAQueryApplicationStateBounded(XCUIApplication *app)
{
  __block XCUIApplicationState state = XCUIApplicationStateUnknown;
  [FBXCAXClientProxy withApplicationStateTimeout:TEAAppStateLookupTimeoutSec do:^{
    state = app.state;
  }];
  return state;
}

static id<FBXCAccessibilityElement> _Nullable TEAAXElementForBundleId(NSString *bundleId, pid_t * _Nullable outPid)
{
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    if (outPid != NULL && sysAx != nil) {
      *outPid = sysAx.processIdentifier;
    }
    return sysAx;
  }

  for (NSDictionary<NSString *, id> *entry in TEAResolveActiveAxEntries()) {
    if ([entry[@"bundleId"] isEqualToString:bundleId]) {
      id<FBXCAccessibilityElement> axEl = entry[@"axElement"];
      if (outPid != NULL) {
        *outPid = (pid_t)[entry[@"pid"] intValue];
      }
      return axEl;
    }
  }

  return nil;
}

/// Checks whether a running foreground app's accessibility server is loaded and responsive,
/// without ever reading `automationSession` (which blocks for 60s in testmanagerd during cold start),
/// and without touching `XCAXClient_iOS`'s internal one-shot `cachedAccessibilityLoadedValuesForPIDs`
/// cache (which `cachedAccessibilityLoadedValueForPID:` destructively deletes and whose backing
/// `NSMutableDictionary` is mutated on `XCAXClient_iOS.queue`).
///
/// The first confirmation for any `(pid, bundleId)` verifies via a fast, bounded
/// (`withAXTimeout:0.35`) shallow AX snapshot (`inDepth:NO`), which fails quickly with
/// `kAXErrorServerNotFound` while cold-starting and succeeds in ~5–20ms once the app's AX server
/// is live (including pre-existing apps started before `TeaHelper`). Confirmed PIDs are cached
/// in `TEAReadyPIDCache` (guarded by `TEAReadyPIDLock`) so subsequent checks complete in <1ms.
static BOOL TEAProbeAccessibilityReadyForElement(
  id<FBXCAccessibilityElement> axElement,
  NSString *bundleId,
  pid_t pid
)
{
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    return axElement != nil;
  }
  if (axElement == nil || pid <= 0) {
    return NO;
  }

  // Fast path: already confirmed ready for this exact (pid, bundleId) in this runner session.
  if (TEAIsPIDCachedReady(pid, bundleId)) {
    return YES;
  }

  // Bounded shallow AX verification (depth=1, scalar frame + elementType only).
  // Handles BOTH cold-launching apps (returns kAXErrorServerNotFound in ~10-25ms) and
  // pre-existing apps launched before TeaHelper (succeeds in ~5-20ms and caches PID).
  __block id<FBXCElementSnapshot> shallowSnap = nil;
  __block NSError *probeError = nil;
  NSError *axTimeoutError = nil;
  NSTimeInterval start = NSProcessInfo.processInfo.systemUptime;
  BOOL inTime = [FBXCAXClientProxy.sharedClient withAXTimeout:TEAReadinessProbeTimeoutSec do:^{
    shallowSnap = [FBXCAXClientProxy.sharedClient snapshotForElement:axElement
                                                          attributes:@[@"XC_kAXXCAttributeFrame", @"XC_kAXXCAttributeElementType"]
                                                             inDepth:NO
                                                               error:&probeError];
  } error:&axTimeoutError];
  NSTimeInterval elapsedMs = (NSProcessInfo.processInfo.systemUptime - start) * 1000.0;

  if (shallowSnap != nil) {
    TEAMarkPIDReady(pid, bundleId);
    NSLog(@"[TeaHelper] AX ready (shallow probe %.1fms) bundle=%@ pid=%d children=%lu frame=%@",
          elapsedMs, bundleId, pid,
          (unsigned long)shallowSnap.children.count, NSStringFromCGRect(shallowSnap.frame));
    return YES;
  }

  NSLog(@"[TeaHelper] AX not ready (shallow probe %.1fms inTime=%d) bundle=%@ pid=%d err=%@",
        elapsedMs, inTime, bundleId, pid,
        probeError.localizedDescription ?: axTimeoutError.localizedDescription ?: @"nil");
  return NO;
}

@implementation TEAWDAActiveAppInfo

- (instancetype)initWithBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
             isSystemApplication:(BOOL)isSystemApplication
                    isForeground:(BOOL)isForeground
{
  self = [super init];
  if (self != nil) {
    _bundleId = [bundleId copy];
    _pid = pid;
    _isSystemApplication = isSystemApplication;
    _isForeground = isForeground;
  }
  return self;
}

@end

@implementation TEAWDAReadinessResult

- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                       detail:(nullable NSString *)detail
{
  self = [super init];
  if (self != nil) {
    _ready = ready;
    _activeBundleId = [activeBundleId copy];
    _detail = [detail copy];
  }
  return self;
}

@end

@implementation TEAWDABridge

+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren
{
  int clampedDepth = (int)MIN((NSInteger)62, MAX((NSInteger)1, maxDepth));
  int clampedChildren = (int)MAX((NSInteger)1, maxChildren);

  FBConfiguration *config = FBConfiguration.sharedInstance;
  // Disable XCTest's 60s application quiescence and animation cool-off waits.
  config.waitForIdleTimeout = 0.0;
  config.animationCoolOffTimeout = 0.0;
  // Keep WDA's pre-snapshot responsiveness probe disabled so animated pages never abort snapshots.
  config.accessibilityDeadline = 0.0;
  // Align WDA's XCAXClient_iOS snapshot limits with TEA's SnapshotPolicy.
  config.snapshotMaxDepth = clampedDepth;
  config.snapshotMaxChildren = clampedChildren;
  config.shouldUseCompactResponses = YES;
  [config disableRemoteQueryEvaluation];
  [config disableApplicationUIInterruptionsHandling];
  [config disableScreenshots];
  [config disableScreenRecordings];
  // XCUIAutomation on modern iOS reads DisableDiagnosticScreenshots (WDA's disableScreenshots only sets legacy DisableScreenshots).
  [[NSUserDefaults standardUserDefaults] setBool:YES forKey:@"DisableDiagnosticScreenshots"];
  // Set maxArrayCount via WDA's single defaultParameters swizzle (replaces duplicate Swift swizzle).
  FBSetCustomParameterForElementSnapshot(@"maxArrayCount", @(clampedChildren));
}

+ (BOOL)isScreenLocked
{
  return [XCUIDevice sharedDevice].fb_isScreenLocked || !UIApplication.sharedApplication.isProtectedDataAvailable;
}

+ (NSArray<TEAWDAActiveAppInfo *> *)activeAppsInfo
{
  NSArray<NSDictionary<NSString *, id> *> *entries = TEAResolveActiveAxEntries();
  NSMutableArray<TEAWDAActiveAppInfo *> *results = [NSMutableArray arrayWithCapacity:entries.count + 1];
  NSMutableSet<NSString *> *seenBundleIds = [NSMutableSet set];
  BOOL hasSpringBoard = NO;

  for (NSDictionary<NSString *, id> *entry in entries) {
    NSString *bundleId = entry[@"bundleId"];
    if (bundleId.length == 0 || [seenBundleIds containsObject:bundleId]) {
      continue;
    }
    [seenBundleIds addObject:bundleId];

    pid_t pid = (pid_t)[entry[@"pid"] intValue];
    BOOL isSystem = [bundleId isEqualToString:TEASpringBoardBundleId];
    if (isSystem) {
      hasSpringBoard = YES;
    }
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
    BOOL isForeground = (TEAQueryApplicationStateBounded(app) == XCUIApplicationStateRunningForeground);
    [results addObject:[[TEAWDAActiveAppInfo alloc] initWithBundleId:bundleId
                                                                 pid:pid
                                                 isSystemApplication:isSystem
                                                        isForeground:isForeground]];
  }

  if (!hasSpringBoard) {
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    if (sysAx != nil) {
      XCUIApplication *sbApp = [[XCUIApplication alloc] initWithBundleIdentifier:TEASpringBoardBundleId];
      BOOL sbForeground = (TEAQueryApplicationStateBounded(sbApp) == XCUIApplicationStateRunningForeground);
      [results addObject:[[TEAWDAActiveAppInfo alloc] initWithBundleId:TEASpringBoardBundleId
                                                                   pid:sysAx.processIdentifier
                                                   isSystemApplication:YES
                                                          isForeground:sbForeground]];
    }
  }

  return results.copy;
}

+ (TEAWDAReadinessResult *)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId
{
  NSString *trimmedTarget = [targetBundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (trimmedTarget.length == 0) {
    trimmedTarget = nil;
  }

  NSArray<NSDictionary<NSString *, id> *> *entries = TEAResolveActiveAxEntries();

  // Resolve current foreground app from active AX applications (never scraping SpringBoard sceneID).
  NSString *currentForegroundBundleId = nil;
  pid_t currentForegroundPid = 0;
  id<FBXCAccessibilityElement> currentForegroundAx = nil;

  NSString *externalAlertBundleId = nil;
  pid_t externalAlertPid = 0;
  id<FBXCAccessibilityElement> externalAlertAx = nil;

  BOOL springboardInActive = NO;
  id<FBXCAccessibilityElement> springboardAx = [FBXCAXClientProxy.sharedClient systemApplication];

  for (NSDictionary<NSString *, id> *entry in entries) {
    NSString *bundleId = entry[@"bundleId"];
    pid_t pid = (pid_t)[entry[@"pid"] intValue];
    id<FBXCAccessibilityElement> axEl = entry[@"axElement"];

    if (TEAIsIgnoredHelperBundleId(bundleId)) {
      continue;
    }
    if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
      springboardInActive = YES;
      if (axEl != nil) {
        springboardAx = axEl;
      }
      continue;
    }
    if (TEAIsExternalSystemAlertBundleId(bundleId)) {
      XCUIApplication *alertApp = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
      if (TEAQueryApplicationStateBounded(alertApp) == XCUIApplicationStateRunningForeground) {
        externalAlertBundleId = bundleId;
        externalAlertPid = pid;
        externalAlertAx = axEl;
      }
      continue;
    }

    XCUIApplication *candidateApp = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
    if (TEAQueryApplicationStateBounded(candidateApp) == XCUIApplicationStateRunningForeground) {
      currentForegroundBundleId = bundleId;
      currentForegroundPid = pid;
      currentForegroundAx = axEl;
      break;
    }
  }

  if (currentForegroundBundleId == nil && externalAlertBundleId != nil) {
    currentForegroundBundleId = externalAlertBundleId;
    currentForegroundPid = externalAlertPid;
    currentForegroundAx = externalAlertAx;
  }

  if (currentForegroundBundleId == nil && springboardAx != nil) {
    XCUIApplication *sbApp = [[XCUIApplication alloc] initWithBundleIdentifier:TEASpringBoardBundleId];
    if (springboardInActive || TEAQueryApplicationStateBounded(sbApp) == XCUIApplicationStateRunningForeground) {
      currentForegroundBundleId = TEASpringBoardBundleId;
      currentForegroundPid = springboardAx.processIdentifier;
      currentForegroundAx = springboardAx;
    }
  }

  // Case A: Explicit target bundle ID (e.g. pending launch tracked from openApp).
  if (trimmedTarget != nil) {
    if ([trimmedTarget isEqualToString:TEASpringBoardBundleId]) {
      BOOL sbReady = (springboardAx != nil);
      return [[TEAWDAReadinessResult alloc] initWithReady:sbReady
                                           activeBundleId:sbReady ? TEASpringBoardBundleId : currentForegroundBundleId
                                                   detail:sbReady ? nil : @"SpringBoard accessibility element is unavailable."];
    }

    // Locate target in active AX applications.
    id<FBXCAccessibilityElement> targetAx = nil;
    pid_t targetPid = 0;
    for (NSDictionary<NSString *, id> *entry in entries) {
      if ([entry[@"bundleId"] isEqualToString:trimmedTarget]) {
        targetAx = entry[@"axElement"];
        targetPid = (pid_t)[entry[@"pid"] intValue];
        break;
      }
    }

    XCUIApplication *targetApp = [[XCUIApplication alloc] initWithBundleIdentifier:trimmedTarget];
    XCUIApplicationState targetState = TEAQueryApplicationStateBounded(targetApp);
    if (targetPid <= 0 && targetAx != nil) {
      targetPid = targetAx.processIdentifier;
    }

    if (targetState != XCUIApplicationStateRunningForeground) {
      NSString *fgNote = currentForegroundBundleId != nil
        ? [NSString stringWithFormat:@" (current foreground: %@)", currentForegroundBundleId]
        : @"";
      NSString *detail = [NSString stringWithFormat:
        @"Waiting for target app '%@' to finish launching and enter foreground%@.",
        trimmedTarget, fgNote];
      return [[TEAWDAReadinessResult alloc] initWithReady:NO
                                           activeBundleId:currentForegroundBundleId
                                                   detail:detail];
    }

    if (targetAx == nil) {
      NSString *detail = [NSString stringWithFormat:
        @"Target app '%@' is starting up and has not registered with the accessibility server yet.",
        trimmedTarget];
      return [[TEAWDAReadinessResult alloc] initWithReady:NO
                                           activeBundleId:trimmedTarget
                                                   detail:detail];
    }

    BOOL ready = TEAProbeAccessibilityReadyForElement(targetAx, trimmedTarget, targetPid);
    if (ready) {
      return [[TEAWDAReadinessResult alloc] initWithReady:YES
                                           activeBundleId:trimmedTarget
                                                   detail:nil];
    }
    NSString *detail = [NSString stringWithFormat:
      @"Target app '%@' is starting up and its accessibility service is not ready yet.",
      trimmedTarget];
    return [[TEAWDAReadinessResult alloc] initWithReady:NO
                                         activeBundleId:trimmedTarget
                                                 detail:detail];
  }

  // Case B: No explicit target bundle ID — inspect the current foreground app.
  if (currentForegroundBundleId == nil || currentForegroundAx == nil) {
    return [[TEAWDAReadinessResult alloc] initWithReady:NO
                                         activeBundleId:nil
                                                 detail:@"No foreground application is currently reporting accessibility readiness."];
  }

  if ([currentForegroundBundleId isEqualToString:TEASpringBoardBundleId]) {
    return [[TEAWDAReadinessResult alloc] initWithReady:YES
                                         activeBundleId:TEASpringBoardBundleId
                                                 detail:nil];
  }

  BOOL ready = TEAProbeAccessibilityReadyForElement(currentForegroundAx, currentForegroundBundleId, currentForegroundPid);
  if (ready) {
    return [[TEAWDAReadinessResult alloc] initWithReady:YES
                                         activeBundleId:currentForegroundBundleId
                                                 detail:nil];
  }

  NSString *detail = [NSString stringWithFormat:
    @"Foreground app '%@' is starting up and its accessibility service is not ready yet.",
    currentForegroundBundleId];
  return [[TEAWDAReadinessResult alloc] initWithReady:NO
                                       activeBundleId:currentForegroundBundleId
                                               detail:detail];
}

+ (nullable NSValue *)springBoardFrameWithTimeout:(NSTimeInterval)timeout
                                            error:(NSError * _Nullable * _Nullable)error
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx == nil) {
    if (error != NULL) {
      *error = TEAMakeWDAError(
        TEAWDAErrorCodeSpringBoardUnavailable,
        @"SpringBoard accessibility element is unavailable."
      );
    }
    return nil;
  }
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 1.5;
  __block id<FBXCElementSnapshot> shallowSnap = nil;
  __block NSError *snapError = nil;
  NSError *axTimeoutError = nil;
  BOOL completedInTime = [FBXCAXClientProxy.sharedClient withAXTimeout:effectiveTimeout do:^{
    shallowSnap = [FBXCAXClientProxy.sharedClient snapshotForElement:sysAx
                                                          attributes:@[@"XC_kAXXCAttributeFrame"]
                                                             inDepth:NO
                                                               error:&snapError];
  } error:&axTimeoutError];
  if (shallowSnap == nil) {
    if (error != NULL) {
      if (snapError != nil) {
        *error = snapError;
      } else if (axTimeoutError != nil) {
        *error = axTimeoutError;
      } else if (!completedInTime) {
        *error = TEAMakeWDAError(
          TEAWDAErrorCodeSpringBoardFrameTimeout,
          [NSString stringWithFormat:@"Timed out reading SpringBoard frame after %.1fs.", effectiveTimeout]
        );
      } else {
        *error = TEAMakeWDAError(
          TEAWDAErrorCodeSpringBoardNil,
          @"SpringBoard frame snapshot returned nil."
        );
      }
    }
    return nil;
  }
  CGRect frame = shallowSnap.frame;
  if (CGRectIsNull(frame) || CGRectIsInfinite(frame) ||
      !isfinite(frame.origin.x) || !isfinite(frame.origin.y) ||
      !isfinite(frame.size.width) || !isfinite(frame.size.height) ||
      frame.size.width <= 1.0 || frame.size.height <= 1.0) {
    if (error != NULL) {
      *error = TEAMakeWDAError(
        TEAWDAErrorCodeSpringBoardInvalidFrame,
        [NSString stringWithFormat:@"SpringBoard returned an invalid frame: %@", NSStringFromCGRect(frame)]
      );
    }
    return nil;
  }
  return [NSValue valueWithCGRect:frame];
}

+ (nullable id<XCUIElementSnapshot>)captureSnapshotForBundleId:(NSString *)bundleId
                                                       timeout:(NSTimeInterval)timeout
                                                         error:(NSError * _Nullable * _Nullable)error
{
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    return [self captureSpringBoardSnapshotWithTimeout:timeout error:error];
  }

  pid_t pid = 0;
  id<FBXCAccessibilityElement> axElement = TEAAXElementForBundleId(bundleId, &pid);
  if (axElement == nil) {
    if (error != NULL) {
      *error = TEAMakeWDAError(TEAWDAErrorCodeElementNotActive, [NSString stringWithFormat:
        @"Could not locate an active accessibility element for '%@'.", bundleId]);
    }
    return nil;
  }

  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 4.0;
  NSArray<NSString *> *attrs = TEASnapshotAttributes();

  __block id<FBXCElementSnapshot> snapshot = nil;
  __block NSError *snapError = nil;
  NSError *axTimeoutError = nil;
  BOOL completedInTime = [FBXCAXClientProxy.sharedClient withAXTimeout:effectiveTimeout do:^{
    snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:axElement
                                                       attributes:attrs
                                                          inDepth:YES
                                                            error:&snapError];
  } error:&axTimeoutError];

  if (snapshot != nil) {
    if (pid > 0) {
      TEAMarkPIDReady(pid, bundleId);
    }
    return (id<XCUIElementSnapshot>)snapshot;
  }

  NSError *effectiveError = nil;
  if (snapError != nil) {
    effectiveError = snapError;
  } else if (axTimeoutError != nil) {
    effectiveError = axTimeoutError;
  } else if (!completedInTime) {
    effectiveError = TEAMakeWDAError(TEAWDAErrorCodeSnapshotTimeout, [NSString stringWithFormat:
      @"Timed out capturing accessibility snapshot for '%@' after %.1fs.", bundleId, effectiveTimeout]);
  } else {
    effectiveError = TEAMakeWDAError(TEAWDAErrorCodeSnapshotNil, [NSString stringWithFormat:
      @"Accessibility snapshot for '%@' returned nil.", bundleId]);
  }

  // Only evict readiness cache when AX explicitly reports kAXErrorServerNotFound
  // (e.g. app process restarted mid-flight), never on kAXErrorIPCTimeout or arbitrary snapshot errors.
  if (TEAErrorIsAXServerNotFound(effectiveError)) {
    TEAEvictReadyCacheForBundleId(bundleId);
  }

  if (error != NULL) {
    *error = effectiveError;
  }
  return nil;
}

+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithTimeout:(NSTimeInterval)timeout
                                                                    error:(NSError * _Nullable * _Nullable)error
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx == nil) {
    if (error != NULL) {
      *error = TEAMakeWDAError(TEAWDAErrorCodeSpringBoardUnavailable, @"SpringBoard accessibility element is unavailable.");
    }
    return nil;
  }

  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 2.0;
  NSArray<NSString *> *attrs = TEASnapshotAttributes();

  __block id<FBXCElementSnapshot> snapshot = nil;
  __block NSError *snapError = nil;
  NSError *axTimeoutError = nil;
  BOOL completedInTime = [FBXCAXClientProxy.sharedClient withAXTimeout:effectiveTimeout do:^{
    snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:sysAx
                                                       attributes:attrs
                                                          inDepth:YES
                                                            error:&snapError];
  } error:&axTimeoutError];

  if (snapshot != nil) {
    return (id<XCUIElementSnapshot>)snapshot;
  }

  if (error != NULL) {
    if (snapError != nil) {
      *error = snapError;
    } else if (axTimeoutError != nil) {
      *error = axTimeoutError;
    } else if (!completedInTime) {
      *error = TEAMakeWDAError(TEAWDAErrorCodeSpringBoardTimeout, [NSString stringWithFormat:
        @"Timed out capturing SpringBoard accessibility snapshot after %.1fs.", effectiveTimeout]);
    } else {
      *error = TEAMakeWDAError(TEAWDAErrorCodeSpringBoardNil, @"SpringBoard accessibility snapshot returned nil.");
    }
  }
  return nil;
}

+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                          interfaceOrientation:(NSInteger)interfaceOrientation
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error
{
  long long displayID = [FBScreen displayID];
  UIInterfaceOrientation orientation = (UIInterfaceOrientation)interfaceOrientation;
  XCSynthesizedEventRecord *record = nil;

  if (hasEndPoint && moveOffsetSec > 0.0) {
    CGFloat distance = (CGFloat)hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y);
    if (distance >= 1.0) {
      CGFloat pointsPerSecond = distance / (CGFloat)moveOffsetSec;
      NSTimeInterval holdDuration = MAX(0.0, liftOffsetSec - moveOffsetSec);
      record = [XCUIApplication fb_pressDragEventFromPoint:startPoint
                                               forDuration:0.0
                                                   toPoint:endPoint
                                           pointsPerSecond:pointsPerSecond
                                       thenHoldForDuration:holdDuration
                                                 displayID:displayID
                                      interfaceOrientation:orientation];
    }
  }

  if (record == nil) {
    // Single tap or press-and-hold using typed WDA XCTest headers.
    // Note: `initForTouchAtPoint:offset:` already injects touch-down at offset 0.0.
    XCPointerEventPath *path = [[XCPointerEventPath alloc] initForTouchAtPoint:startPoint offset:0.0];
    if (hasEndPoint && moveOffsetSec > 0.0) {
      [path moveToPoint:endPoint atOffset:moveOffsetSec];
    }
    [path liftUpAtOffset:MAX(0.01, liftOffsetSec)];

    NSString *eventName = name.length > 0 ? name : @"TEA Pointer Gesture";
    if ([XCSynthesizedEventRecord instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)]) {
      record = [[XCSynthesizedEventRecord alloc] initWithName:eventName
                                                    displayID:(unsigned long long)displayID
                                         interfaceOrientation:orientation];
    } else {
      record = [[XCSynthesizedEventRecord alloc] initWithName:eventName
                                         interfaceOrientation:orientation];
    }
    [record addPointerEventPath:path];
  }

  return [FBXCTestDaemonsProxy synthesizeEventWithRecord:record error:error];
}

+ (BOOL)typeText:(NSString *)text
     typingSpeed:(NSUInteger)typingSpeed
           error:(NSError * _Nullable * _Nullable)error
{
  if (text.length == 0) {
    if (error != NULL) {
      *error = TEAMakeWDAError(
        TEAWDAErrorCodeInvalidArgument,
        @"text must be non-empty on iOS; empty string does not clear existing text."
      );
    }
    return NO;
  }
  NSUInteger effectiveSpeed = typingSpeed > 0 ? typingSpeed : TEADefaultTypingSpeed;
  return FBTypeText(text, effectiveSpeed, error);
}

+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error
{
  return [[XCUIDevice sharedDevice] fb_pressButton:@"home" forDuration:nil error:error];
}

+ (nullable NSData *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                              timeout:(NSTimeInterval)timeout
                                                error:(NSError * _Nullable * _Nullable)error
{
  CGFloat clampedQuality = MIN((CGFloat)1.0, MAX((CGFloat)0.01, compressionQuality));
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;

  @autoreleasepool {
    XCUIScreen *screen = [FBScreen currentScreenWithError:error];
    if (screen == nil) {
      return nil;
    }
    NSData *rawData = [FBScreenshot takeInOriginalResolutionWithScreenID:screen.displayID
                                                      compressionQuality:clampedQuality
                                                                     uti:UTTypeJPEG
                                                                 timeout:effectiveTimeout
                                                                   error:error];
    if (rawData == nil) {
      return nil;
    }
    NSError *processError = nil;
    NSData *processed = [[[FBImageProcessor alloc] init] scaledImageWithData:rawData
                                                                         uti:UTTypeJPEG
                                                               scalingFactor:1.0
                                                          compressionQuality:clampedQuality
                                                                       error:&processError];
    if (processed == nil || processed.length == 0) {
      if (error != NULL) {
        *error = processError ?: TEAMakeWDAError(
          TEAWDAErrorCodeImageProcessingFailed,
          @"Failed to process JPEG screenshot via FBImageProcessor."
        );
      }
      return nil;
    }
    return processed;
  }
}

+ (BOOL)setClipboardText:(NSString *)text
                   error:(NSError * _Nullable * _Nullable)error
{
  NSData *utf8Data = [text dataUsingEncoding:NSUTF8StringEncoding];
  if (utf8Data == nil) {
    if (error != NULL) {
      *error = TEAMakeWDAError(TEAWDAErrorCodeClipboardEncode, @"Failed to encode clipboard text as UTF-8.");
    }
    return NO;
  }
  return [FBPasteboard setData:utf8Data forType:@"plaintext" error:error];
}

+ (BOOL)openUrl:(NSString *)url
          error:(NSError * _Nullable * _Nullable)error
{
  return [[XCUIDevice sharedDevice] fb_openUrl:url error:error];
}

+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                 timeout:(NSTimeInterval)timeout
                                   error:(NSError * _Nullable * _Nullable)error
{
  TEAEvictReadyCacheForBundleId(bundleId);
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;
  __block NSException *caughtException = nil;
  BOOL completedInTime = [FBXCAXClientProxy withApplicationStateTimeout:effectiveTimeout do:^{
    @try {
      XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
      [app terminate];
    } @catch (NSException *exception) {
      caughtException = exception;
    }
  }];
  if (caughtException != nil) {
    if (error != NULL) {
      NSString *reason = caughtException.reason.length > 0
        ? caughtException.reason
        : caughtException.name;
      *error = TEAMakeWDAError(
        TEAWDAErrorCodeTerminateFailed,
        [NSString stringWithFormat:@"Failed to terminate application '%@': %@", bundleId, reason]
      );
    }
    return NO;
  }
  if (!completedInTime) {
    if (error != NULL) {
      *error = TEAMakeWDAError(
        TEAWDAErrorCodeTerminateTimeout,
        [NSString stringWithFormat:@"Timed out terminating application '%@' after %.1fs.", bundleId, effectiveTimeout]
      );
    }
    return NO;
  }
  return YES;
}

+ (void)resetCachedReadinessState
{
  NSLock *lock = TEAReadyPIDLock();
  [lock lock];
  [TEAReadyPIDCache() removeAllObjects];
  [lock unlock];
}

@end
