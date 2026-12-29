#import "WDABridge.h"

#import <ImageIO/ImageIO.h>
#import <UIKit/UIKit.h>
@import UniformTypeIdentifiers;

#import "FBActiveAppDetectionPoint.h"
#import "FBConfiguration.h"
#import "FBElementTypeTransformer.h"
#import "FBElementUtils.h"
#import "FBHTTPServer.h"
#import "FBImageProcessor.h"
#import "FBImageUtils.h"
#import "FBMathUtils.h"
#import "FBScreen.h"
#import "FBScreenshot.h"
#import "FBXCAXClientProxy.h"
#import "FBXCAccessibilityElement.h"
#import "FBXCElementSnapshot.h"
#import "FBXCTestDaemonsProxy.h"
#import "XCAXClient_iOS.h"
#import "XCAXClient_iOS+FBSnapshotReqParams.h"
#import "XCPointerEventPath.h"
#import "XCSynthesizedEventRecord.h"
#import "XCUIApplication.h"
#import "XCUIApplication+FBHelpers.h"
#import "XCUIDevice.h"
#import "XCUIDevice+FBHelpers.h"
#import "XCUIElement+FBTyping.h"
#import "XCUIScreen.h"

static NSString *const TEASpringBoardBundleId = @"com.apple.springboard";
static NSString *const TEAWDAErrorDomain = @"dev.tea.helper.wda";
static NSString *const TEAWDAErrorNameKey = @"TEAWDAErrorName";
static NSString *const TEAWDAErrorIsTimeoutKey = @"TEAWDAErrorIsTimeout";

static const NSTimeInterval TEAStartupAXTimeoutSec = 4.0;
// Keep WDA accessibilityDeadline disabled (0.0) so WDA's swizzled snapshot path does not
// swallow cold-start kAXErrorServerNotFound into an "unresponsive within 1.0s" timeout error;
// startup _setAXTimeout (4.0s) bounds actual AX IPC hangs cleanly.
static const NSTimeInterval TEAStartupAccessibilityDeadlineSec = 0.0;
static const NSUInteger TEADefaultMaxTypingFrequency = 30;

#pragma mark - Value Objects

@implementation TEAWDADisplayMetrics
- (instancetype)initWithWidthPt:(double)widthPt heightPt:(double)heightPt scale:(double)scale
                        widthPx:(NSInteger)widthPx heightPx:(NSInteger)heightPx
           interfaceOrientation:(NSInteger)interfaceOrientation
{
  if ((self = [super init])) {
    _widthPt = widthPt; _heightPt = heightPt; _scale = scale;
    _widthPx = widthPx; _heightPx = heightPx; _interfaceOrientation = interfaceOrientation;
  }
  return self;
}
@end

@implementation TEAWDAHitTestResult
- (instancetype)initWithPid:(pid_t)pid windowContextID:(int64_t)windowContextID bundleId:(nullable NSString *)bundleId
{
  if ((self = [super init])) {
    _pid = pid; _windowContextID = windowContextID; _bundleId = [bundleId copy];
  }
  return self;
}
@end

@implementation TEAWDAElementProbe
+ (instancetype)invalidProbe
{
  return [[self alloc] initWithValid:NO hasIsVisible:NO visible:NO hasVisiblePoint:NO
                        visiblePoint:CGPointZero frame:CGRectZero pid:0 windowContextID:0
                     elementTypeName:nil label:nil identifier:nil];
}
- (instancetype)initWithValid:(BOOL)valid hasIsVisible:(BOOL)hasIsVisible visible:(BOOL)visible
              hasVisiblePoint:(BOOL)hasVisiblePoint visiblePoint:(CGPoint)visiblePoint
                        frame:(CGRect)frame pid:(pid_t)pid windowContextID:(int64_t)windowContextID
              elementTypeName:(nullable NSString *)elementTypeName
                        label:(nullable NSString *)label
                   identifier:(nullable NSString *)identifier
{
  if ((self = [super init])) {
    _valid = valid; _hasIsVisible = hasIsVisible; _visible = visible;
    _hasVisiblePoint = hasVisiblePoint; _visiblePoint = visiblePoint;
    _frame = frame; _pid = pid; _windowContextID = windowContextID;
    _elementTypeName = [elementTypeName copy];
    _label = [label copy];
    _identifier = [identifier copy];
  }
  return self;
}
@end

@implementation TEAWDAAxAppEntry
- (instancetype)initWithBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(id)axElement
{
  if ((self = [super init])) {
    _bundleId = [bundleId copy]; _pid = pid; _axElement = axElement;
  }
  return self;
}
@end

@implementation TEAWDAForegroundResolution
- (instancetype)initWithActiveApp:(nullable TEAWDAAxAppEntry *)activeApp
               fallbackRegularApp:(nullable TEAWDAAxAppEntry *)fallbackRegularApp
{
  if ((self = [super init])) {
    _activeApp = activeApp; _fallbackRegularApp = fallbackRegularApp;
  }
  return self;
}
@end

@implementation TEAWDACapturedJpeg
- (instancetype)initWithData:(NSData *)data widthPx:(NSInteger)widthPx heightPx:(NSInteger)heightPx
{
  if ((self = [super init])) {
    _data = [data copy]; _widthPx = widthPx; _heightPx = heightPx;
  }
  return self;
}
@end

@implementation TEAWDAHttpRequest
- (instancetype)initWithMethod:(NSString *)method path:(NSString *)path
                   queryParams:(NSDictionary<NSString *, NSString *> *)queryParams body:(NSData *)body
{
  if ((self = [super init])) {
    _method = [method copy]; _path = [path copy]; _queryParams = [queryParams copy]; _body = [body copy];
  }
  return self;
}
@end

@implementation TEAWDAHttpResponse
- (instancetype)initWithStatusCode:(NSInteger)statusCode contentType:(NSString *)contentType
                      extraHeaders:(NSDictionary<NSString *, NSString *> *)extraHeaders body:(NSData *)body
{
  if ((self = [super init])) {
    _statusCode = statusCode; _contentType = [contentType copy];
    _extraHeaders = [extraHeaders copy]; _body = [body copy];
  }
  return self;
}
@end

#pragma mark - Minimal Last-Foreground State (iOS 26 TCC-alert demotion guard)

static NSLock *TEALastForegroundLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static TEAWDAAxAppEntry * _Nullable TEALastForegroundEntry = nil;

static TEAWDAAxAppEntry * _Nullable TEAReadLastForeground(void)
{
  NSLock *lock = TEALastForegroundLock();
  [lock lock];
  TEAWDAAxAppEntry *entry = TEALastForegroundEntry;
  [lock unlock];
  return entry;
}

static void TEARecordLastForeground(
  NSString * _Nullable bundleId,
  pid_t pid,
  id<FBXCAccessibilityElement> _Nullable axElement
)
{
  NSLock *lock = TEALastForegroundLock();
  [lock lock];
  if (bundleId.length > 0 && pid > 0) {
    id resolvedAx = axElement;
    if (resolvedAx == nil && TEALastForegroundEntry.pid == pid &&
        [TEALastForegroundEntry.bundleId isEqualToString:bundleId]) {
      resolvedAx = TEALastForegroundEntry.axElement;
    }
    if (resolvedAx != nil) {
      TEALastForegroundEntry = [[TEAWDAAxAppEntry alloc] initWithBundleId:bundleId pid:pid axElement:resolvedAx];
    }
  } else {
    TEALastForegroundEntry = nil;
  }
  [lock unlock];
}

#pragma mark - Internal Helpers

static NSError *TEAMakeWDAError(NSString *errorName, BOOL isTimeout, NSString *message)
{
  return [NSError errorWithDomain:TEAWDAErrorDomain
                             code:(isTimeout ? 2 : 1)
                         userInfo:@{
    NSLocalizedDescriptionKey: message ?: @"Unknown WDA bridge error.",
    TEAWDAErrorNameKey: errorName.length > 0 ? errorName : @"WDABridgeError",
    TEAWDAErrorIsTimeoutKey: @(isTimeout),
  }];
}

static BOOL TEAIsIgnoredHelperBundleId(NSString * _Nullable bundleId)
{
  if (bundleId == nil) { return YES; }
  NSString *lowered = [[bundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] lowercaseString];
  if (lowered.length == 0 || [lowered isEqualToString:@"unknown"] || [lowered isEqualToString:@"com.apple.inputui"]) {
    return YES;
  }
  if ([lowered isEqualToString:@"dev.tea.helper"] || [lowered hasPrefix:@"dev.tea.helper."] ||
      [lowered isEqualToString:@"dev.tea.ioshelper"] || [lowered hasPrefix:@"dev.tea.ioshelper."] ||
      [lowered hasSuffix:@".xctrunner"]) {
    return YES;
  }
  NSString *mainBundleId = NSBundle.mainBundle.bundleIdentifier.lowercaseString;
  return mainBundleId.length > 0 && [lowered isEqualToString:mainBundleId];
}

static NSString * _Nullable TEAResolveBundleIdForPID(pid_t pid)
{
  if (pid <= 0) { return nil; }
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx != nil && sysAx.processIdentifier == pid) { return TEASpringBoardBundleId; }
  NSString *bid = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid].bundleID;
  if (bid.length > 0 && ![bid isEqualToString:@"unknown"]) { return bid; }
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  return (lastFg.pid == pid) ? lastFg.bundleId : nil;
}

static NSArray<TEAWDAAxAppEntry *> *TEAResolveActiveAxEntries(void)
{
  FBXCAXClientProxy *axProxy = FBXCAXClientProxy.sharedClient;
  NSArray<id<FBXCAccessibilityElement>> *axElements = [axProxy activeApplications] ?: @[];
  NSMutableArray<TEAWDAAxAppEntry *> *entries = [NSMutableArray arrayWithCapacity:axElements.count];

  for (id<FBXCAccessibilityElement> axEl in axElements) {
    pid_t pid = axEl.processIdentifier;
    NSString *bundleId = pid > 0 ? [axProxy monitoredApplicationWithProcessIdentifier:pid].bundleID : nil;
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) {
      NSArray<NSDictionary<NSString *, id> *> *infos = [XCUIApplication fb_appsInfoWithAxElements:@[axEl]] ?: @[];
      NSDictionary<NSString *, id> *info = infos.firstObject;
      if (pid <= 0 && info != nil) { pid = (pid_t)[info[@"pid"] intValue]; }
      if ([info[@"bundleId"] isKindOfClass:NSString.class]) { bundleId = info[@"bundleId"]; }
    }
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) { continue; }
    [entries addObject:[[TEAWDAAxAppEntry alloc] initWithBundleId:bundleId pid:pid axElement:axEl]];
  }
  return entries;
}

static BOOL TEAIsFiniteNonEmptyFrame(CGRect frame)
{
  return !CGRectIsNull(frame) && !CGRectIsInfinite(frame) &&
    isfinite(frame.origin.x) && isfinite(frame.origin.y) &&
    isfinite(frame.size.width) && isfinite(frame.size.height) &&
    frame.size.width > 0.0 && frame.size.height > 0.0;
}

static BOOL TEASnapshotContainsBlockingAlert(id<FBXCElementSnapshot> snapshot)
{
  XCUIElementType type = snapshot.elementType;
  if ((type == XCUIElementTypeAlert || type == XCUIElementTypeSheet || type == XCUIElementTypeDialog) &&
      TEAIsFiniteNonEmptyFrame(snapshot.frame))
  {
    return YES;
  }
  for (id<FBXCElementSnapshot> child in snapshot.children) {
    if (TEASnapshotContainsBlockingAlert(child)) {
      return YES;
    }
  }
  return NO;
}

static BOOL TEASpringBoardHasBlockingAlert(void)
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx == nil) { return NO; }
  NSError *snapError = nil;
  id<FBXCElementSnapshot> snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:sysAx
                                                                             attributes:@[
    @"XC_kAXXCAttributeElementType",
    @"XC_kAXXCAttributeFrame",
  ]
                                                                                inDepth:YES
                                                                                  error:&snapError];
  if (snapshot == nil) { return NO; }
  return TEASnapshotContainsBlockingAlert(snapshot);
}

static UIInterfaceOrientation TEAQueryInterfaceOrientationForPID(pid_t pid)
{
  if (pid <= 0) { return UIInterfaceOrientationUnknown; }
  XCUIApplication *app = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
  if (app == nil) { return UIInterfaceOrientationUnknown; }
  UIInterfaceOrientation orientation = UIInterfaceOrientationUnknown;
  @try {
    orientation = app.interfaceOrientation;
  } @catch (NSException *_) {
    orientation = UIInterfaceOrientationUnknown;
  }
  switch (orientation) {
    case UIInterfaceOrientationPortrait:
    case UIInterfaceOrientationPortraitUpsideDown:
    case UIInterfaceOrientationLandscapeLeft:
    case UIInterfaceOrientationLandscapeRight:
      return orientation;
    default:
      return UIInterfaceOrientationUnknown;
  }
}

static BOOL TEAIsTimeoutError(NSError * _Nullable err)
{
  NSError *cur = err;
  for (NSUInteger depth = 0; cur != nil && depth < 6; depth++) {
    if (cur.code == -25205) { // kAXErrorIPCTimeout
      return YES;
    }
    NSString *desc = cur.localizedDescription;
    if (desc.length > 0 &&
        ([desc rangeOfString:@"kAXErrorIPCTimeout" options:NSCaseInsensitiveSearch].location != NSNotFound ||
         [desc rangeOfString:@"timeout" options:NSCaseInsensitiveSearch].location != NSNotFound ||
         [desc rangeOfString:@"timed out" options:NSCaseInsensitiveSearch].location != NSNotFound ||
         [desc rangeOfString:@"did not confirm its main run loop is responsive" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
      return YES;
    }
    id underlying = cur.userInfo[NSUnderlyingErrorKey];
    cur = [underlying isKindOfClass:NSError.class] ? (NSError *)underlying : nil;
  }
  return NO;
}

static BOOL TEAIsServerNotFoundError(NSError * _Nullable err)
{
  NSError *cur = err;
  for (NSUInteger depth = 0; cur != nil && depth < 6; depth++) {
    if (cur.code == -25204) { // kAXErrorServerNotFound
      return YES;
    }
    NSString *desc = cur.localizedDescription;
    if (desc.length > 0 &&
        [desc rangeOfString:@"kAXErrorServerNotFound" options:NSCaseInsensitiveSearch].location != NSNotFound) {
      return YES;
    }
    id underlying = cur.userInfo[NSUnderlyingErrorKey];
    cur = [underlying isKindOfClass:NSError.class] ? (NSError *)underlying : nil;
  }
  return NO;
}

/// Leak-free single-element root attribute probe replacing `notifyWhenEventLoopIsIdleForApplication:`.
/// Probes `Frame` + `IsValid` + `WindowContextId` directly via AX `attributesForElement:`.
/// Unregistered apps, invalid elements, empty/non-finite frames, and AX IPC timeouts all safely
/// return `NO` (never leaking uncancelled daemon callbacks and never throwing HTTP 500).
static BOOL TEAProbeRootAccessibilityReadiness(
  id<FBXCAccessibilityElement> _Nullable axElement,
  NSString *bundleId,
  NSString * _Nullable * _Nullable outDetail
)
{
  if (outDetail != NULL) { *outDetail = nil; }
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    BOOL ready = (axElement != nil);
    if (!ready && outDetail != NULL) {
      *outDetail = @"SpringBoard accessibility element is unavailable.";
    }
    return ready;
  }
  if (axElement == nil) {
    if (outDetail != NULL) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", bundleId];
    }
    return NO;
  }

  NSError *attrError = nil;
  NSDictionary *attrs = nil;
  @try {
    attrs = [FBXCAXClientProxy.sharedClient attributesForElement:axElement
                                                      attributes:@[
      @"XC_kAXXCAttributeFrame",
      @"XC_kAXXCAttributeIsValid",
      @"XC_kAXXCAttributeWindowContextId",
    ]
                                                           error:&attrError];
  } @catch (NSException *ex) {
    if (outDetail != NULL) {
      NSString *reason = ex.reason.length > 0 ? ex.reason : (ex.name ?: @"AXException");
      *outDetail = [NSString stringWithFormat:@"Target app '%@' accessibility probe failed (%@).", bundleId, reason];
    }
    return NO;
  }

  if (attrs == nil) {
    if (outDetail != NULL) {
      if (TEAIsTimeoutError(attrError)) {
        *outDetail = [NSString stringWithFormat:@"Target app '%@' accessibility probe timed out (kAXErrorIPCTimeout); the main thread may still be busy initializing.", bundleId];
      } else if (attrError == nil || TEAIsServerNotFoundError(attrError)) {
        *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", bundleId];
      } else {
        NSString *token = attrError.domain.length > 0
          ? [NSString stringWithFormat:@"%@#%ld", attrError.domain, (long)attrError.code]
          : @"AXProbeFailed";
        *outDetail = [NSString stringWithFormat:@"Target app '%@' accessibility server is not ready yet (%@).", bundleId, token];
      }
    }
    return NO;
  }

  CGRect frame = CGRectZero;
  BOOL hasValidFrame = NO;
  id frameVal = attrs[@"XC_kAXXCAttributeFrame"];
  if ([frameVal isKindOfClass:NSValue.class]) {
    frame = [(NSValue *)frameVal CGRectValue];
    hasValidFrame = TEAIsFiniteNonEmptyFrame(frame);
  } else if ([frameVal isKindOfClass:NSDictionary.class]) {
    if (CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)frameVal, &frame)) {
      hasValidFrame = TEAIsFiniteNonEmptyFrame(frame);
    }
  }

  NSNumber *isValidNum = [attrs[@"XC_kAXXCAttributeIsValid"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeIsValid"] : nil;
  if (isValidNum != nil && !isValidNum.boolValue) {
    if (outDetail != NULL) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' accessibility element is not valid yet.", bundleId];
    }
    return NO;
  }
  if (!hasValidFrame) {
    if (outDetail != NULL) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' has not reported a valid screen frame yet.", bundleId];
    }
    return NO;
  }
  return YES;
}

static TEAWDAForegroundResolution *TEAResolveForegroundFromEntries(NSArray<TEAWDAAxAppEntry *> *entries)
{
  NSMutableArray<TEAWDAAxAppEntry *> *regularEntries = [NSMutableArray array];
  BOOL springboardInActive = NO;
  id<FBXCAccessibilityElement> springboardAx = [FBXCAXClientProxy.sharedClient systemApplication];

  for (TEAWDAAxAppEntry *entry in entries) {
    if (TEAIsIgnoredHelperBundleId(entry.bundleId)) { continue; }
    if ([entry.bundleId isEqualToString:TEASpringBoardBundleId]) {
      springboardInActive = YES;
      if (entry.axElement != nil) { springboardAx = (id<FBXCAccessibilityElement>)entry.axElement; }
      continue;
    }
    [regularEntries addObject:entry];
  }

  TEAWDAAxAppEntry *currentForeground = nil;
  TEAWDAAxAppEntry *fallbackRegular = nil;
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  NSString *checkedBundleId = nil;

  if (lastFg != nil) {
    for (TEAWDAAxAppEntry *entry in regularEntries) {
      if ([entry.bundleId isEqualToString:lastFg.bundleId]) {
        fallbackRegular = entry;
        checkedBundleId = lastFg.bundleId;
        XCUIApplication *monitored = entry.pid > 0
          ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:entry.pid]
          : [[XCUIApplication alloc] initWithBundleIdentifier:entry.bundleId];
        if (monitored.state == XCUIApplicationStateRunningForeground) {
          currentForeground = entry;
        }
        break;
      }
    }
  }
  if (fallbackRegular == nil && regularEntries.count > 0) {
    fallbackRegular = regularEntries.firstObject;
  }
  if (currentForeground == nil) {
    for (TEAWDAAxAppEntry *entry in regularEntries) {
      if ([entry.bundleId isEqualToString:checkedBundleId]) { continue; }
      XCUIApplication *monitored = entry.pid > 0
        ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:entry.pid]
        : [[XCUIApplication alloc] initWithBundleIdentifier:entry.bundleId];
      if (monitored.state == XCUIApplicationStateRunningForeground) {
        currentForeground = entry;
        break;
      }
    }
  }

  // Mirrors WDA `FBSession.m:360-362`: when iOS 26 demotes/drops the underlying app from
  // `FocusedApplications` during a SpringBoard TCC alert, inspect `TEALastForegroundEntry` directly.
  if (currentForeground == nil && lastFg != nil && ![lastFg.bundleId isEqualToString:checkedBundleId]) {
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:lastFg.bundleId];
    XCUIApplicationState lastState = app.state;
    pid_t queriedPid = (pid_t)app.processID;
    pid_t effectivePid = queriedPid > 0 ? queriedPid : lastFg.pid;
    id<FBXCAccessibilityElement> effectiveAx = nil;
    if (lastState >= XCUIApplicationStateRunningBackgroundSuspended) {
      effectiveAx = app.accessibilityElement;
      if (effectiveAx == nil && effectivePid > 0) {
        effectiveAx = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:effectivePid].accessibilityElement;
      }
      if (effectiveAx == nil && (queriedPid <= 0 || queriedPid == lastFg.pid)) {
        effectiveAx = (id<FBXCAccessibilityElement>)lastFg.axElement;
      }
    }
    if (effectivePid <= 0 && effectiveAx != nil) { effectivePid = effectiveAx.processIdentifier; }

    if (lastState == XCUIApplicationStateRunningForeground && effectiveAx != nil) {
      currentForeground = [[TEAWDAAxAppEntry alloc] initWithBundleId:lastFg.bundleId pid:effectivePid axElement:effectiveAx];
    } else if ((lastState == XCUIApplicationStateRunningBackground ||
                lastState == XCUIApplicationStateRunningBackgroundSuspended) && effectiveAx != nil) {
      if (fallbackRegular == nil) {
        fallbackRegular = [[TEAWDAAxAppEntry alloc] initWithBundleId:lastFg.bundleId pid:effectivePid axElement:effectiveAx];
      }
    } else if (lastState == XCUIApplicationStateNotRunning) {
      TEARecordLastForeground(nil, 0, nil);
    }
  }

  if (currentForeground != nil) {
    TEARecordLastForeground(currentForeground.bundleId, currentForeground.pid, (id<FBXCAccessibilityElement>)currentForeground.axElement);
  } else if (springboardAx != nil) {
    XCUIApplication *sbApp = [XCUIApplication fb_systemApplication];
    if (springboardInActive || sbApp.state == XCUIApplicationStateRunningForeground) {
      currentForeground = [[TEAWDAAxAppEntry alloc] initWithBundleId:TEASpringBoardBundleId
                                                                 pid:springboardAx.processIdentifier
                                                           axElement:springboardAx];
    }
  }
  return [[TEAWDAForegroundResolution alloc] initWithActiveApp:currentForeground fallbackRegularApp:fallbackRegular];
}

#pragma mark - TEAWDABridge

@implementation TEAWDABridge

+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
{
  int clampedDepth = (int)MIN((NSInteger)62, MAX((NSInteger)1, maxDepth));

  FBConfiguration *config = FBConfiguration.sharedInstance;
  config.waitForIdleTimeout = 0.0;
  config.animationCoolOffTimeout = 0.0;
  config.accessibilityDeadline = TEAStartupAccessibilityDeadlineSec;
  config.snapshotMaxDepth = clampedDepth;
  // Keep modal views and their siblings available to the caller. Our direct AX
  // path can run before XCTest supplies query parameters. WDA's
  // excludeNonModalElements = NO only removes the override.
  FBSetCustomParameterForElementSnapshot(FBSnapshotHonorModalViewsKey, @NO);
  config.maxTypingFrequency = TEADefaultMaxTypingFrequency;
  config.shouldUseCompactResponses = YES;
  [config disableRemoteQueryEvaluation];
  [config disableApplicationUIInterruptionsHandling];
  [config disableScreenshots];
  [config disableScreenRecordings];
  [[NSUserDefaults standardUserDefaults] setBool:YES forKey:@"DisableDiagnosticScreenshots"];

  // Set process-wide AXTimeout ONCE at startup (WDA itself has 0 per-call `withAXTimeout:` sites;
  // per-call wrappers add 2 synchronous IPCs + recursive lock overhead and wedge the serial AX channel).
  id axClient = [XCUIDevice.sharedDevice accessibilityInterface];
  if ([axClient respondsToSelector:@selector(_setAXTimeout:error:)]) {
    NSError *axErr = nil;
    [(XCAXClient_iOS *)axClient _setAXTimeout:TEAStartupAXTimeoutSec error:&axErr];
  }
}

+ (BOOL)isScreenLocked
{
  return [XCUIDevice sharedDevice].fb_isScreenLocked || !UIApplication.sharedApplication.isProtectedDataAvailable;
}

+ (nullable TEAWDADisplayMetrics *)displayMetricsWithKnownSnapshotSize:(CGSize)knownSnapshotSize
                                                             activePid:(pid_t)activePid
                                                                 error:(NSError * _Nullable * _Nullable)error
{
  NSError *screenError = nil;
  XCUIScreen *screen = [FBScreen currentScreenWithError:&screenError];
  double scale = screen.scale;
  CGRect rawBoundsPx = screen.bounds;
  if (screen == nil || !isfinite(scale) || scale <= 0.0 ||
      !isfinite(rawBoundsPx.size.width) || !isfinite(rawBoundsPx.size.height) ||
      rawBoundsPx.size.width <= 1.0 || rawBoundsPx.size.height <= 1.0) {
    if (error != NULL) {
      *error = screenError ?: TEAMakeWDAError(@"DisplayMetricsUnavailable", NO, @"XCUIScreen returned invalid display bounds or scale.");
    }
    return nil;
  }

  BOOL hasValidNonSquareSnapshot =
    isfinite(knownSnapshotSize.width) && isfinite(knownSnapshotSize.height) &&
    knownSnapshotSize.width > 1.0 && knownSnapshotSize.height > 1.0 &&
    fabs(knownSnapshotSize.width - knownSnapshotSize.height) > 0.5;

  pid_t resolvedPid = activePid > 0 ? activePid : TEAReadLastForeground().pid;
  UIInterfaceOrientation reportedOrientation = TEAQueryInterfaceOrientationForPID(resolvedPid);

  if (reportedOrientation == UIInterfaceOrientationUnknown) {
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
    if (sbPid > 0 && sbPid != resolvedPid) {
      UIInterfaceOrientation sbOrientation = TEAQueryInterfaceOrientationForPID(sbPid);
      if (sbOrientation != UIInterfaceOrientationUnknown) {
        BOOL conflicts = hasValidNonSquareSnapshot &&
          ((knownSnapshotSize.width > knownSnapshotSize.height) != UIInterfaceOrientationIsLandscape(sbOrientation));
        if (!conflicts) { reportedOrientation = sbOrientation; }
      }
    }
  }

  UIInterfaceOrientation layoutOrientation = reportedOrientation;
  if (layoutOrientation == UIInterfaceOrientationUnknown) {
    layoutOrientation = (hasValidNonSquareSnapshot && knownSnapshotSize.width > knownSnapshotSize.height)
      ? UIInterfaceOrientationLandscapeRight
      : UIInterfaceOrientationPortrait;
  }

  CGSize logicalSize = CGSizeMake(rawBoundsPx.size.width / scale, rawBoundsPx.size.height / scale);
  if (UIInterfaceOrientationIsPortrait(layoutOrientation) && logicalSize.width > logicalSize.height) {
    logicalSize = CGSizeMake(logicalSize.height, logicalSize.width);
  }
  logicalSize = FBAdjustDimensionsForApplication(logicalSize, layoutOrientation);

  CGFloat shortPx = MIN(rawBoundsPx.size.width, rawBoundsPx.size.height);
  CGFloat longPx = MAX(rawBoundsPx.size.width, rawBoundsPx.size.height);
  BOOL isLandscape = UIInterfaceOrientationIsLandscape(layoutOrientation);
  return [[TEAWDADisplayMetrics alloc] initWithWidthPt:logicalSize.width
                                              heightPt:logicalSize.height
                                                 scale:scale
                                               widthPx:(NSInteger)llround(isLandscape ? longPx : shortPx)
                                              heightPx:(NSInteger)llround(isLandscape ? shortPx : longPx)
                                  interfaceOrientation:(NSInteger)reportedOrientation];
}

+ (NSString *)shortElementTypeName:(XCUIElementType)elementType
{
  return [FBElementTypeTransformer shortStringWithElementType:elementType];
}

+ (TEAWDAForegroundResolution *)resolveForegroundApp
{
  return TEAResolveForegroundFromEntries(TEAResolveActiveAxEntries());
}

+ (nullable NSString *)foregroundBundleId
{
  TEAWDAForegroundResolution *res = [self resolveForegroundApp];
  if ([res.activeApp.bundleId isEqualToString:TEASpringBoardBundleId] && res.fallbackRegularApp != nil) {
    if (TEASpringBoardHasBlockingAlert()) {
      return res.fallbackRegularApp.bundleId;
    }
    TEARecordLastForeground(nil, 0, nil);
  }
  return res.activeApp.bundleId;
}

+ (BOOL)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId
                                         outBundleId:(NSString * _Nullable * _Nullable)outBundleId
                                           outDetail:(NSString * _Nullable * _Nullable)outDetail
{
  if (outBundleId != NULL) { *outBundleId = nil; }
  if (outDetail != NULL) { *outDetail = nil; }

  NSString *trimmedTarget = [targetBundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (trimmedTarget.length == 0) { trimmedTarget = nil; }

  NSArray<TEAWDAAxAppEntry *> *entries = TEAResolveActiveAxEntries();
  TEAWDAForegroundResolution *res = TEAResolveForegroundFromEntries(entries);
  TEAWDAAxAppEntry *active = res.activeApp;

  if (trimmedTarget != nil) {
    if ([trimmedTarget isEqualToString:TEASpringBoardBundleId]) {
      id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
      BOOL ready = (sysAx != nil);
      if (outBundleId != NULL) { *outBundleId = ready ? TEASpringBoardBundleId : active.bundleId; }
      if (!ready && outDetail != NULL) { *outDetail = @"SpringBoard accessibility element is unavailable."; }
      return ready;
    }

    pid_t targetPid = 0;
    id<FBXCAccessibilityElement> targetAx = nil;
    for (TEAWDAAxAppEntry *entry in entries) {
      if ([entry.bundleId isEqualToString:trimmedTarget]) {
        targetPid = entry.pid;
        targetAx = (id<FBXCAccessibilityElement>)entry.axElement;
        break;
      }
    }
    BOOL isForeground = [active.bundleId isEqualToString:trimmedTarget];
    if (isForeground && targetAx == nil) {
      targetAx = (id<FBXCAccessibilityElement>)active.axElement;
      if (targetPid <= 0) { targetPid = active.pid; }
    }
    if (!isForeground || targetAx == nil) {
      XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:trimmedTarget];
      XCUIApplicationState st = app.state;
      if (targetPid <= 0) { targetPid = (pid_t)app.processID; }
      if (targetAx == nil && st >= XCUIApplicationStateRunningBackgroundSuspended) {
        targetAx = app.accessibilityElement ?: (targetPid > 0 ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:targetPid].accessibilityElement : nil);
      }
      if (!isForeground) {
        BOOL overlayOverTarget = [active.bundleId isEqualToString:TEASpringBoardBundleId] &&
          [res.fallbackRegularApp.bundleId isEqualToString:trimmedTarget] &&
          TEASpringBoardHasBlockingAlert();
        isForeground = (st == XCUIApplicationStateRunningForeground) ||
          ((st == XCUIApplicationStateRunningBackground || st == XCUIApplicationStateRunningBackgroundSuspended) && overlayOverTarget);
      }
    }
    if (targetPid <= 0 && targetAx != nil) { targetPid = targetAx.processIdentifier; }

    if (!isForeground) {
      if (outBundleId != NULL) { *outBundleId = active.bundleId; }
      if (outDetail != NULL) {
        NSString *fgNote = active.bundleId != nil ? [NSString stringWithFormat:@" (current foreground: %@)", active.bundleId] : @"";
        *outDetail = [NSString stringWithFormat:@"Waiting for target app '%@' to finish launching and enter foreground%@.", trimmedTarget, fgNote];
      }
      return NO;
    }
    if (outBundleId != NULL) { *outBundleId = trimmedTarget; }
    if (targetAx == nil) {
      if (outDetail != NULL) {
        *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", trimmedTarget];
      }
      return NO;
    }
    BOOL ready = TEAProbeRootAccessibilityReadiness(targetAx, trimmedTarget, outDetail);
    if (ready && targetPid > 0) {
      TEARecordLastForeground(trimmedTarget, targetPid, targetAx);
    }
    return ready;
  }

  if (active == nil || active.axElement == nil) {
    if (outDetail != NULL) { *outDetail = @"No foreground application is currently reporting accessibility readiness."; }
    return NO;
  }
  if (outBundleId != NULL) { *outBundleId = active.bundleId; }
  BOOL ready = TEAProbeRootAccessibilityReadiness((id<FBXCAccessibilityElement>)active.axElement, active.bundleId, outDetail);
  if (ready && active.pid > 0 && ![active.bundleId isEqualToString:TEASpringBoardBundleId]) {
    TEARecordLastForeground(active.bundleId, active.pid, (id<FBXCAccessibilityElement>)active.axElement);
  }
  return ready;
}

+ (BOOL)checkResponsiveForAxElement:(nullable id)axElement
                                pid:(pid_t)pid
                           bundleId:(NSString *)bundleId
                             detail:(NSString * _Nullable * _Nullable)outDetail
{
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    id<FBXCAccessibilityElement> sysAx = (id<FBXCAccessibilityElement>)axElement ?: [FBXCAXClientProxy.sharedClient systemApplication];
    return TEAProbeRootAccessibilityReadiness(sysAx, TEASpringBoardBundleId, outDetail);
  }
  id<FBXCAccessibilityElement> resolvedAx = (id<FBXCAccessibilityElement>)axElement;
  if (resolvedAx == nil && pid > 0) {
    resolvedAx = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid].accessibilityElement;
  }
  if (resolvedAx == nil) {
    TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
    if (lastFg != nil && ((pid > 0 && lastFg.pid == pid) || [lastFg.bundleId isEqualToString:bundleId])) {
      resolvedAx = (id<FBXCAccessibilityElement>)lastFg.axElement;
    }
  }
  if (resolvedAx == nil && bundleId.length > 0) {
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
    if (app.state >= XCUIApplicationStateRunningBackgroundSuspended) {
      resolvedAx = app.accessibilityElement;
    }
  }
  return TEAProbeRootAccessibilityReadiness(resolvedAx, bundleId, outDetail);
}

+ (void)recordForegroundBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(nullable id)axElement
{
  TEARecordLastForeground(bundleId, pid, (id<FBXCAccessibilityElement>)axElement);
}

+ (void)clearLastForeground
{
  TEARecordLastForeground(nil, 0, nil);
}

+ (BOOL)isSpringBoardCoveringCenterWithPortraitWidthPt:(double)portraitWidthPt
                                      portraitHeightPt:(double)portraitHeightPt
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
  if (sbPid <= 0) { return NO; }

  CGFloat portraitW = 0.0, portraitH = 0.0;
  if (isfinite(portraitWidthPt) && isfinite(portraitHeightPt) && portraitWidthPt > 1.0 && portraitHeightPt > 1.0) {
    portraitW = (CGFloat)MIN(portraitWidthPt, portraitHeightPt);
    portraitH = (CGFloat)MAX(portraitWidthPt, portraitHeightPt);
  } else {
    XCUIScreen *screen = [FBScreen currentScreenWithError:nil];
    double scale = screen.scale;
    CGRect boundsPx = screen.bounds;
    if (screen == nil || !isfinite(scale) || scale <= 0.0 || boundsPx.size.width <= 1.0 || boundsPx.size.height <= 1.0) {
      return NO;
    }
    portraitW = MIN(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
    portraitH = MAX(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
  }
  id<FBXCAccessibilityElement> hit = nil;
  @try {
    hit = [FBActiveAppDetectionPoint axElementWithPoint:CGPointMake(portraitW * (CGFloat)0.5, portraitH * (CGFloat)0.5)];
  } @catch (NSException *_) {
    return NO;
  }
  return hit != nil && hit.processIdentifier == sbPid;
}

+ (NSArray<NSString *> *)springBoardNotificationBannerTexts
{
  NSMutableArray<NSString *> *texts = [NSMutableArray array];
  @try {
    // Matches WDA `FBSession.m:369` targeted notification banner predicate (~26 ms vs 59 ms full SpringBoard tree).
    NSPredicate *pred = [NSPredicate predicateWithFormat:@"identifier == %@ OR identifier == %@",
                         @"NotificationShortLookView", @"NCNotificationShortLookView"];
    NSArray<XCUIElement *> *matches = [[[XCUIApplication.fb_systemApplication descendantsMatchingType:XCUIElementTypeAny]
                                        matchingPredicate:pred] allElementsBoundByIndex];
    for (XCUIElement *banner in matches) {
      NSString *label = [banner.label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
      if (label.length == 0) {
        NSMutableArray<NSString *> *parts = [NSMutableArray array];
        for (XCUIElement *st in [banner.staticTexts allElementsBoundByIndex]) {
          NSString *s = [st.label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
          if (s.length > 0 && ![parts.lastObject isEqualToString:s]) { [parts addObject:s]; }
        }
        label = [parts componentsJoinedByString:@" "];
      }
      if (label.length > 0 && ![texts containsObject:label]) {
        [texts addObject:label];
      }
    }
  } @catch (NSException *_) {
  }
  return texts.copy;
}

+ (nullable id<XCUIElementSnapshot>)captureSnapshotForAxElement:(id)axElement
                                                       bundleId:(NSString *)bundleId
                                                          error:(NSError * _Nullable * _Nullable)error
{
  BOOL isSpringBoard = [bundleId isEqualToString:TEASpringBoardBundleId];
  if (axElement == nil) {
    if (error != NULL) {
      *error = isSpringBoard
        ? TEAMakeWDAError(@"SpringBoardUnavailable", NO, @"SpringBoard accessibility element is unavailable.")
        : TEAMakeWDAError(@"ElementNotActive", NO, [NSString stringWithFormat:@"Could not locate an active accessibility element for '%@'.", bundleId]);
    }
    return nil;
  }

  NSError *snapError = nil;
  id<FBXCElementSnapshot> snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:(id<FBXCAccessibilityElement>)axElement
                                                                             attributes:nil
                                                                                inDepth:YES
                                                                                  error:&snapError];
  if (snapshot != nil) {
    return (id<XCUIElementSnapshot>)snapshot;
  }
  if (error != NULL) {
    *error = snapError ?: TEAMakeWDAError(
      isSpringBoard ? @"SpringBoardNil" : @"SnapshotNil",
      NO,
      [NSString stringWithFormat:@"Accessibility snapshot for '%@' returned nil.", bundleId]
    );
  }
  return nil;
}

+ (nullable id<XCUIElementSnapshot>)captureShallowSnapshotForAxElement:(id)axElement
                                                              bundleId:(NSString *)bundleId
                                                              maxDepth:(NSInteger)maxDepth
                                                                 error:(NSError * _Nullable * _Nullable)error
{
  int clampedDepth = (int)MIN((NSInteger)62, MAX((NSInteger)1, maxDepth));
  // All hierarchy requests are serialized by AppAndAlertObserver on the main actor.
  // WDA restores an absent override when passed nil.
  id previousCustomDepth = FBGetCustomParameterForElementSnapshot(FBSnapshotMaxDepthKey);
  @try {
    FBConfiguration.sharedInstance.snapshotMaxDepth = clampedDepth;
    return [self captureSnapshotForAxElement:axElement bundleId:bundleId error:error];
  } @finally {
    FBSetCustomParameterForElementSnapshot(FBSnapshotMaxDepthKey, previousCustomDepth);
  }
}

+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithError:(NSError * _Nullable * _Nullable)error
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  return [self captureSnapshotForAxElement:sysAx bundleId:TEASpringBoardBundleId error:error];
}

#pragma mark - Typed Snapshot Getters

+ (nullable id)axElementForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(accessibilityElement)]) { return nil; }
  return ((id<FBXCElementSnapshot>)snapshot).accessibilityElement;
}

+ (nullable NSString *)uidForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  id<FBXCAccessibilityElement> axEl = [self axElementForSnapshot:snapshot];
  if (axEl == nil) { return nil; }
  NSString *uid = [FBElementUtils uidWithAccessibilityElement:axEl];
  return uid.length > 0 ? uid : nil;
}

+ (pid_t)processIdentifierForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  id<FBXCAccessibilityElement> axEl = [self axElementForSnapshot:snapshot];
  return axEl != nil ? axEl.processIdentifier : 0;
}

+ (int64_t)windowContextIDForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil) { return 0; }
  NSObject *obj = (NSObject *)snapshot;
  if ([obj respondsToSelector:NSSelectorFromString(@"windowContextID")]) {
    id val = [obj valueForKey:@"windowContextID"];
    if ([val isKindOfClass:NSNumber.class]) {
      int64_t ctx = (int64_t)[(NSNumber *)val unsignedIntValue];
      if (ctx > 0) { return ctx; }
    }
  }
  if ([obj respondsToSelector:@selector(additionalAttributes)]) {
    NSDictionary *extra = ((id<FBXCElementSnapshot>)snapshot).additionalAttributes;
    id val = extra[@"XC_kAXXCAttributeWindowContextId"];
    if ([val isKindOfClass:NSNumber.class]) {
      return (int64_t)[(NSNumber *)val unsignedIntValue];
    }
  }
  return 0;
}

+ (uint64_t)traitsForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(traits)]) { return 0; }
  return (uint64_t)((id<FBXCElementSnapshot>)snapshot).traits;
}

+ (BOOL)isMainWindowForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(isMainWindow)]) { return NO; }
  return ((id<FBXCElementSnapshot>)snapshot).isMainWindow;
}

+ (BOOL)hasKeyboardFocusForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(hasKeyboardFocus)]) { return NO; }
  return ((id<FBXCElementSnapshot>)snapshot).hasKeyboardFocus;
}

#pragma mark - Single-Element Live Probe & Error-Path Hit-Test

+ (nullable TEAWDAElementProbe *)probeAttributesForAxElement:(id)axElement
                                                       error:(NSError * _Nullable * _Nullable)error
{
  if (axElement == nil) { return [TEAWDAElementProbe invalidProbe]; }
  id<FBXCAccessibilityElement> fbAx = (id<FBXCAccessibilityElement>)axElement;
  NSError *attrError = nil;
  NSDictionary *attrs = nil;
  @try {
    attrs = [FBXCAXClientProxy.sharedClient attributesForElement:fbAx
                                                      attributes:@[
      @"XC_kAXXCAttributeVisiblePoint",
      @"XC_kAXXCAttributeIsVisible",
      @"XC_kAXXCAttributeWindowContextId",
      @"XC_kAXXCAttributeFrame",
      @"XC_kAXXCAttributeIsValid",
      @"XC_kAXXCAttributeElementType",
      @"XC_kAXXCAttributeLabel",
      @"XC_kAXXCAttributeIdentifier",
    ]
                                                           error:&attrError];
  } @catch (NSException *exception) {
    attrError = TEAMakeWDAError(@"ElementProbeFailed", NO, exception.reason ?: exception.name);
  }
  // A failed AX read cannot establish that the cached element has been destroyed.
  if (attrs == nil || attrError != nil) {
    if (error != NULL) {
      // Preserve timeouts even when AX only supplies a numeric error code.
      *error = TEAIsTimeoutError(attrError)
        ? TEAMakeWDAError(@"ElementProbeTimeout", YES, attrError.localizedDescription)
        : (attrError ?: TEAMakeWDAError(@"ElementProbeFailed", NO, @"No live attributes returned."));
    }
    return nil;
  }

  CGRect frame = CGRectZero;
  BOOL hasFrame = NO;
  id frameVal = attrs[@"XC_kAXXCAttributeFrame"];
  if ([frameVal isKindOfClass:NSValue.class]) {
    frame = [(NSValue *)frameVal CGRectValue];
    hasFrame = !CGRectIsNull(frame) && !CGRectIsInfinite(frame);
  } else if ([frameVal isKindOfClass:NSDictionary.class]) {
    hasFrame = CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)frameVal, &frame);
  }

  NSNumber *isValidNum = [attrs[@"XC_kAXXCAttributeIsValid"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeIsValid"] : nil;
  if (isValidNum != nil && !isValidNum.boolValue) { return [TEAWDAElementProbe invalidProbe]; }
  if (isValidNum == nil && !(hasFrame && frame.size.width > 0 && frame.size.height > 0)) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"ElementProbeIncomplete", NO, @"No validity or usable frame returned.");
    }
    return nil;
  }

  NSNumber *isVisibleNum = [attrs[@"XC_kAXXCAttributeIsVisible"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeIsVisible"] : nil;

  CGPoint visiblePoint = CGPointZero;
  BOOL hasVisiblePoint = NO;
  id vpVal = attrs[@"XC_kAXXCAttributeVisiblePoint"];
  if ([vpVal isKindOfClass:NSValue.class]) {
    visiblePoint = [(NSValue *)vpVal CGPointValue];
    hasVisiblePoint = isfinite(visiblePoint.x) && isfinite(visiblePoint.y);
  } else if ([vpVal isKindOfClass:NSDictionary.class]) {
    hasVisiblePoint = CGPointMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)vpVal, &visiblePoint)
      && isfinite(visiblePoint.x) && isfinite(visiblePoint.y);
  }

  NSNumber *ctxNum = [attrs[@"XC_kAXXCAttributeWindowContextId"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeWindowContextId"] : nil;
  int64_t windowContextID = ctxNum != nil ? (int64_t)ctxNum.unsignedIntValue : 0;

  NSNumber *typeNum = [attrs[@"XC_kAXXCAttributeElementType"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeElementType"] : nil;
  NSString *elementTypeName = (typeNum != nil)
    ? [TEAWDABridge shortElementTypeName:(XCUIElementType)typeNum.unsignedIntegerValue] : nil;
  if (elementTypeName.length == 0) { elementTypeName = nil; }

  id rawLabel = attrs[@"XC_kAXXCAttributeLabel"];
  NSString *label = ([rawLabel isKindOfClass:NSString.class] && ((NSString *)rawLabel).length > 0)
    ? (NSString *)rawLabel : nil;

  id rawIdentifier = attrs[@"XC_kAXXCAttributeIdentifier"];
  NSString *identifier = ([rawIdentifier isKindOfClass:NSString.class] && ((NSString *)rawIdentifier).length > 0)
    ? (NSString *)rawIdentifier : nil;

  return [[TEAWDAElementProbe alloc] initWithValid:YES
                                      hasIsVisible:(isVisibleNum != nil)
                                           visible:(isVisibleNum != nil ? isVisibleNum.boolValue : YES)
                                   hasVisiblePoint:hasVisiblePoint
                                      visiblePoint:visiblePoint
                                             frame:frame
                                               pid:fbAx.processIdentifier
                                   windowContextID:windowContextID
                                   elementTypeName:elementTypeName
                                             label:label
                                        identifier:identifier];
}

+ (nullable TEAWDAHitTestResult *)hitTestAtPortraitPoint:(CGPoint)point
                                             expectedPid:(pid_t)expectedPid
{
  if (!isfinite(point.x) || !isfinite(point.y)) { return nil; }
  id<FBXCAccessibilityElement> hit = nil;
  @try {
    hit = [FBActiveAppDetectionPoint axElementWithPoint:point];
  } @catch (NSException *_) {
    return nil;
  }
  if (hit == nil || hit.processIdentifier <= 0) { return nil; }

  pid_t hitPid = hit.processIdentifier;
  int64_t windowContextID = 0;
  NSString *bundleId = nil;
  if (expectedPid <= 0 || hitPid == expectedPid) {
    NSDictionary *attrs = [FBXCAXClientProxy.sharedClient attributesForElement:hit
                                                                    attributes:@[@"XC_kAXXCAttributeWindowContextId"]
                                                                         error:nil];
    NSNumber *ctxNum = [attrs[@"XC_kAXXCAttributeWindowContextId"] isKindOfClass:NSNumber.class]
      ? attrs[@"XC_kAXXCAttributeWindowContextId"] : nil;
    if (ctxNum != nil) { windowContextID = (int64_t)ctxNum.unsignedIntValue; }
  } else {
    bundleId = TEAResolveBundleIdForPID(hitPid);
  }
  return [[TEAWDAHitTestResult alloc] initWithPid:hitPid windowContextID:windowContextID bundleId:bundleId];
}

+ (nullable NSDictionary<NSNumber *, NSNumber *> *)windowLayersForPid:(pid_t)pid
{
  if (pid <= 0) { return nil; }
  @try {
    id axElement = nil;
    NSString *bundleId = nil;
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    if (sysAx != nil && sysAx.processIdentifier == pid) {
      axElement = sysAx;
      bundleId = TEASpringBoardBundleId;
    } else {
      XCUIApplication *monitored = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
      if (monitored != nil) {
        axElement = monitored.accessibilityElement;
        bundleId = monitored.bundleID;
      }
      if (axElement == nil) {
        TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
        if (lastFg != nil && lastFg.pid == pid) {
          axElement = lastFg.axElement;
          bundleId = lastFg.bundleId;
        }
      }
      if (axElement == nil) {
        for (TEAWDAAxAppEntry *entry in TEAResolveActiveAxEntries()) {
          if (entry.pid == pid && entry.axElement != nil) {
            axElement = entry.axElement;
            bundleId = entry.bundleId;
            break;
          }
        }
      }
    }
    if (axElement == nil) { return nil; }

    // maxDepth=2 returns the Application root and its back-to-front Window children (~3.5 ms)
    // matching WindowPartitioner.splitApplicationWindows (`layer = 1 + rawIdx`).
    id<XCUIElementSnapshot> shallow = [self captureShallowSnapshotForAxElement:axElement
                                                                      bundleId:(bundleId.length > 0 ? bundleId : @"unknown")
                                                                      maxDepth:2
                                                                         error:nil];
    NSArray<id<XCUIElementSnapshot>> *children = shallow.children;
    if (children.count == 0) { return nil; }

    NSMutableDictionary<NSNumber *, NSNumber *> *layers = [NSMutableDictionary dictionaryWithCapacity:children.count];
    for (NSUInteger idx = 0; idx < children.count; idx++) {
      id<XCUIElementSnapshot> child = children[idx];
      if (child.elementType != XCUIElementTypeWindow) { continue; }
      int64_t ctx = [self windowContextIDForSnapshot:child];
      if (ctx > 0) {
        layers[@(ctx)] = @(1 + (NSInteger)idx);
      }
    }
    return layers.count > 0 ? layers.copy : nil;
  } @catch (NSException *_) {
    return nil;
  }
}

+ (BOOL)hasKeyboardOrActiveFocus
{
  @try {
    TEAWDAForegroundResolution *res = [self resolveForegroundApp];
    TEAWDAAxAppEntry *entry = res.activeApp;
    if (entry == nil) { return NO; }

    XCUIApplication *app = nil;
    if ([entry.bundleId isEqualToString:TEASpringBoardBundleId]) {
      app = [XCUIApplication fb_systemApplication];
    } else {
      if (entry.pid > 0) {
        app = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:entry.pid];
      }
      if (app == nil && entry.bundleId.length > 0) {
        app = [[XCUIApplication alloc] initWithBundleIdentifier:entry.bundleId];
      }
    }
    if (app == nil) { return NO; }

    // Fast path (~10–25 ms): on-screen software keyboard covers the common focused case.
    if (app.keyboards.firstMatch.exists) { return YES; }
    // Fallback (~10–53 ms): WDA native active-focus query covers hardware keyboards and WKWebView inputs.
    return app.fb_activeElement != nil;
  } @catch (NSException *_) {
    // Fail open on unexpected AX probe exceptions so typing is not accompanied by a spurious warning.
    return YES;
  }
}

#pragma mark - Input, Media & System Primitives

+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                            holdStartOffsetSec:(NSTimeInterval)holdStartOffsetSec
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error
{
  XCPointerEventPath *path = [[XCPointerEventPath alloc] initForTouchAtPoint:startPoint offset:0.0];
  if (holdStartOffsetSec > 0.0) {
    [path moveToPoint:startPoint atOffset:holdStartOffsetSec];
  }
  if (hasEndPoint && moveOffsetSec > holdStartOffsetSec) {
    [path moveToPoint:endPoint atOffset:moveOffsetSec];
  }
  [path liftUpAtOffset:MAX(0.01, liftOffsetSec)];

  long long displayID = [FBScreen displayID];
  NSString *eventName = name.length > 0 ? name : @"TEA Pointer Gesture";
  XCSynthesizedEventRecord *record = [XCSynthesizedEventRecord instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)]
    ? [[XCSynthesizedEventRecord alloc] initWithName:eventName displayID:(unsigned long long)displayID interfaceOrientation:UIInterfaceOrientationPortrait]
    : [[XCSynthesizedEventRecord alloc] initWithName:eventName interfaceOrientation:UIInterfaceOrientationPortrait];
  [record addPointerEventPath:path];
  return [FBXCTestDaemonsProxy synthesizeEventWithRecord:record error:error];
}

+ (BOOL)typeText:(NSString *)text error:(NSError * _Nullable * _Nullable)error
{
  NSUInteger speed = FBConfiguration.sharedInstance.maxTypingFrequency;
  return FBTypeText(text, speed > 0 ? speed : TEADefaultMaxTypingFrequency, error);
}

+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = NO;
  @try {
    ok = [[XCUIDevice sharedDevice] fb_pressButton:@"home" forDuration:nil error:error];
  } @catch (NSException *ex) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"HomePressFailed", NO, ex.reason ?: ex.name);
    }
    return NO;
  }
  if (ok) { TEARecordLastForeground(nil, 0, nil); }
  return ok;
}

typedef struct {
  BOOL valid;
  NSInteger orientation;
  NSInteger widthPx;
  NSInteger heightPx;
} TEAJpegProps;

static NSLock *TEAScreenshotLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static TEAJpegProps TEAReadJpegProps(NSData *data)
{
  TEAJpegProps props = { NO, 1, 0, 0 };
  if (!FBIsJpegImage(data)) { return props; }

  CGImageSourceRef src = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
  if (src == NULL) { return props; }
  CFDictionaryRef dict = CGImageSourceCopyPropertiesAtIndex(src, 0, NULL);
  if (dict != NULL) {
    int orient = 1, w = 0, h = 0;
    CFTypeRef vO = CFDictionaryGetValue(dict, kCGImagePropertyOrientation);
    CFTypeRef vW = CFDictionaryGetValue(dict, kCGImagePropertyPixelWidth);
    CFTypeRef vH = CFDictionaryGetValue(dict, kCGImagePropertyPixelHeight);
    if (vO && CFGetTypeID(vO) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vO, kCFNumberIntType, &orient); }
    if (vW && CFGetTypeID(vW) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vW, kCFNumberIntType, &w); }
    if (vH && CFGetTypeID(vH) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vH, kCFNumberIntType, &h); }
    props.orientation = orient;
    props.widthPx = w > 0 ? w : 0;
    props.heightPx = h > 0 ? h : 0;
    props.valid = (props.widthPx > 0 && props.heightPx > 0);
    CFRelease(dict);
  }
  CFRelease(src);
  return props;
}

+ (nullable TEAWDACapturedJpeg *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                                          timeout:(NSTimeInterval)timeout
                                                            error:(NSError * _Nullable * _Nullable)error
{
  CGFloat q = MIN((CGFloat)1.0, MAX((CGFloat)0.01, compressionQuality));
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;
  NSLock *lock = TEAScreenshotLock();
  [lock lock];
  TEAWDACapturedJpeg *captured = nil;
  NSError *localError = nil;
  @try {
    @autoreleasepool {
      XCUIScreen *screen = [FBScreen currentScreenWithError:&localError];
      if (screen != nil) {
        NSData *rawData = [FBScreenshot takeInOriginalResolutionWithScreenID:screen.displayID
                                                          compressionQuality:q
                                                                         uti:UTTypeJPEG
                                                                     timeout:effectiveTimeout
                                                                       error:&localError];
        if (rawData != nil) {
          TEAJpegProps props = TEAReadJpegProps(rawData);
          if (props.valid && props.orientation == 1) {
            captured = [[TEAWDACapturedJpeg alloc] initWithData:rawData widthPx:props.widthPx heightPx:props.heightPx];
          } else {
            // Only normalize rotated or non-JPEG frames. The synchronous path preserves
            // one response per request and does not enqueue work on WDA's MJPEG stream.
            NSData *baked = [[[FBImageProcessor alloc] init] scaledImageWithData:rawData
                                                                           uti:UTTypeJPEG
                                                                 scalingFactor:1.0
                                                            compressionQuality:q
                                                                         error:&localError];
            TEAJpegProps bakedProps = TEAReadJpegProps(baked);
            if (bakedProps.valid && bakedProps.orientation == 1) {
              captured = [[TEAWDACapturedJpeg alloc] initWithData:baked widthPx:bakedProps.widthPx heightPx:bakedProps.heightPx];
            } else if (localError == nil) {
              localError = TEAMakeWDAError(@"ImageProcessingFailed", NO, @"Failed to normalize JPEG screenshot orientation.");
            }
          }
        }
      }
    }
  } @finally {
    [lock unlock];
  }
  if (captured == nil && error != NULL) { *error = localError; }
  return captured;
}

+ (void)setClipboardText:(NSString *)text
{
  UIPasteboard.generalPasteboard.string = text;
}

+ (BOOL)openUrl:(NSString *)url error:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = [[XCUIDevice sharedDevice] fb_openUrl:url error:error];
  if (ok) { TEARecordLastForeground(nil, 0, nil); }
  return ok;
}

+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                   error:(NSError * _Nullable * _Nullable)error
{
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  if ([lastFg.bundleId isEqualToString:bundleId]) {
    TEARecordLastForeground(nil, 0, nil);
  }
  @try {
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
    if (!app.running) {
      return YES;
    }
    [app terminate];
    return YES;
  } @catch (NSException *exception) {
    if (error != NULL) {
      NSString *reason = exception.reason.length > 0 ? exception.reason : exception.name;
      *error = TEAMakeWDAError(@"TerminateFailed", NO, [NSString stringWithFormat:@"Failed to terminate application '%@': %@", bundleId, reason]);
    }
    return NO;
  }
}

@end

#pragma mark - TEAWDAHttpServer

@interface TEAWDAHttpServer ()
@property (nonatomic, strong) FBHTTPServer *server;
@end

@implementation TEAWDAHttpServer

- (instancetype)initWithPort:(uint16_t)port
{
  if ((self = [super init])) {
    _port = port;
    _server = [[FBHTTPServer alloc] init];
    [_server setInterface:@"127.0.0.1"];
    _server.port = port;
    [_server setRouteQueue:dispatch_get_main_queue()];
  }
  return self;
}

- (BOOL)isRunning { return self.server.isRunning; }

+ (void)applyResponse:(TEAWDAHttpResponse *)teaResponse toRouteResponse:(RouteResponse *)routeResponse
{
  routeResponse.statusCode = (HTTPStatusCode)teaResponse.statusCode;
  if (teaResponse.contentType.length > 0) {
    [routeResponse setHeader:@"Content-Type" value:teaResponse.contentType];
  }
  [teaResponse.extraHeaders enumerateKeysAndObjectsUsingBlock:^(NSString *field, NSString *value, BOOL *stop) {
    [routeResponse setHeader:field value:value];
  }];
  [routeResponse respondWithData:teaResponse.body ?: [NSData data]];
}

- (void)registerMethod:(NSString *)method
                  path:(NSString *)path
            standalone:(BOOL)standalone
               handler:(TEAWDAHttpRouteHandler)handler
{
  NSString *upperMethod = method.uppercaseString;
  NSString *registeredPath = [path copy];
  TEAWDAHttpRouteHandler handlerCopy = [handler copy];
  [self.server handleMethod:upperMethod withPath:registeredPath standalone:standalone
                      block:^(RouteRequest *routeRequest, RouteResponse *routeResponse) {
    NSString *resolvedPath = routeRequest.url.path.length > 0 ? routeRequest.url.path : registeredPath;
    TEAWDAHttpRequest *req = [[TEAWDAHttpRequest alloc] initWithMethod:upperMethod
                                                                  path:resolvedPath
                                                           queryParams:routeRequest.params ?: @{}
                                                                  body:routeRequest.body ?: [NSData data]];
    [TEAWDAHttpServer applyResponse:handlerCopy(req) toRouteResponse:routeResponse];
  }];
}

- (void)registerUnknownRouteHandler:(TEAWDAHttpRouteHandler)handler
{
  TEAWDAHttpRouteHandler handlerCopy = [handler copy];
  for (NSString *method in @[@"GET", @"POST", @"PUT", @"DELETE", @"PATCH", @"HEAD", @"OPTIONS"]) {
    [self.server handleMethod:method withPath:@"/*" standalone:YES
                        block:^(RouteRequest *routeRequest, RouteResponse *routeResponse) {
      NSString *wildcard = routeRequest.params[@"wildcards"];
      NSString *resolvedPath = routeRequest.url.path;
      if (resolvedPath.length == 0 || ([resolvedPath isEqualToString:@"/"] && wildcard.length > 0)) {
        resolvedPath = [NSString stringWithFormat:@"/%@", wildcard ?: @""];
      }
      NSMutableDictionary<NSString *, NSString *> *queryParams =
        [routeRequest.params mutableCopy] ?: [NSMutableDictionary dictionary];
      [queryParams removeObjectForKey:@"wildcards"];
      TEAWDAHttpRequest *req = [[TEAWDAHttpRequest alloc] initWithMethod:method
                                                                    path:resolvedPath
                                                             queryParams:queryParams.copy
                                                                    body:routeRequest.body ?: [NSData data]];
      [TEAWDAHttpServer applyResponse:handlerCopy(req) toRouteResponse:routeResponse];
    }];
  }
}

- (BOOL)startWithError:(NSError * _Nullable * _Nullable)error
{
  if (self.port == 0) {
    if (error != NULL) { *error = TEAMakeWDAError(@"InvalidPort", NO, @"Invalid loopback HTTP port: 0"); }
    return NO;
  }
  return [self.server start:error];
}

- (void)stop
{
  if (self.server.isRunning) { [self.server stop:NO]; }
}

@end
