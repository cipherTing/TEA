#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

/// Active application entry resolved directly from WDA's `FBXCAXClientProxy` and
/// `XCUIApplication.fb_appsInfoWithAxElements:` without hand-rolled runtime probes.
@interface TEAWDAActiveAppInfo : NSObject

@property (nonatomic, copy, readonly) NSString *bundleId;
@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, assign, readonly) BOOL isSystemApplication;
@property (nonatomic, assign, readonly) BOOL isForeground;

- (instancetype)initWithBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
             isSystemApplication:(BOOL)isSystemApplication
                    isForeground:(BOOL)isForeground NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Structured result of a non-blocking accessibility readiness check.
@interface TEAWDAReadinessResult : NSObject

@property (nonatomic, assign, readonly, getter=isReady) BOOL ready;
@property (nonatomic, copy, readonly, nullable) NSString *activeBundleId;
@property (nonatomic, copy, readonly, nullable) NSString *detail;

- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                       detail:(nullable NSString *)detail NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Single Objective-C façade over embedded Appium `WebDriverAgentLib.framework` (v16.15.3)
/// without starting `FBWebServer`. Owns all low-level XCTest/AX device operations so Swift
/// runner code stays free of private-API reflection and `unsafeBitCast`.
@interface TEAWDABridge : NSObject

/// Configures `FBConfiguration.sharedInstance` and snapshot IPC bounds (`maxDepth`, `maxChildren`,
/// `maxArrayCount`) via WDA's `FBSetCustomParameterForElementSnapshot`.
+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren;

/// O(1) lock-screen check combining WDA's Darwin lockstate listener (`fb_isScreenLocked`)
/// and `UIApplication.sharedApplication.isProtectedDataAvailable`.
+ (BOOL)isScreenLocked;

/// Returns active applications via `FBXCAXClientProxy.sharedClient.activeApplications` and
/// `XCUIApplication.fb_appsInfoWithAxElements:`, supplemented with SpringBoard (`systemApplication`).
+ (NSArray<TEAWDAActiveAppInfo *> *)activeAppsInfo;

/// Non-blockingly checks whether `targetBundleId` (or the current foreground app when `nil`)
/// has completed cold start and registered its accessibility server, without ever reading
/// XCTest's blocking `automationSession` (60s `target session` hang).
+ (TEAWDAReadinessResult *)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId;

/// Reads SpringBoard's logical frame directly via `FBXCAXClientProxy` with a bounded AX timeout.
/// Returns an `NSValue`-boxed `CGRect`, or `nil` with `error` populated on failure or timeout.
+ (nullable NSValue *)springBoardFrameWithTimeout:(NSTimeInterval)timeout
                                            error:(NSError * _Nullable * _Nullable)error;

/// Captures a deep AX hierarchy snapshot for `bundleId` directly via
/// `FBXCAXClientProxy.sharedClient snapshotForElement:attributes:inDepth:YES` wrapped in
/// `withAXTimeout:timeout`, completely bypassing `XCUIElementQuery._executeWithError:`.
+ (nullable id<XCUIElementSnapshot>)captureSnapshotForBundleId:(NSString *)bundleId
                                                       timeout:(NSTimeInterval)timeout
                                                         error:(NSError * _Nullable * _Nullable)error;

/// Captures SpringBoard's deep AX hierarchy snapshot directly via `FBXCAXClientProxy`
/// with a bounded AX timeout.
+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithTimeout:(NSTimeInterval)timeout
                                                                    error:(NSError * _Nullable * _Nullable)error;

/// Synthesizes a portrait-space pointer gesture (tap, hold, or drag/swipe) via WDA's
/// `XCUIApplication.fb_pressDragEventFromPoint:...` / typed `XCPointerEventPath` and
/// `FBXCTestDaemonsProxy.synthesizeEventWithRecord:error:`.
+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                          interfaceOrientation:(NSInteger)interfaceOrientation
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error;

/// Types text (including `\n` and `XCUIKeyboardKeyDelete`) via WDA's `FBTypeText`.
+ (BOOL)typeText:(NSString *)text
     typingSpeed:(NSUInteger)typingSpeed
           error:(NSError * _Nullable * _Nullable)error;

/// Presses the hardware/system Home button via WDA's `XCUIDevice.fb_pressButton:@"home"`.
+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error;

/// Captures an orientation-normalized native-resolution JPEG screenshot via WDA's
/// `FBScreen` + `FBScreenshot` + `FBImageProcessor`.
+ (nullable NSData *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                              timeout:(NSTimeInterval)timeout
                                                error:(NSError * _Nullable * _Nullable)error;

/// Writes UTF-8 plaintext to `UIPasteboard.generalPasteboard` via WDA's `FBPasteboard`.
+ (BOOL)setClipboardText:(NSString *)text
                   error:(NSError * _Nullable * _Nullable)error;

/// Opens a URL in its default handler via WDA's `XCUIDevice.fb_openUrl:error:`.
+ (BOOL)openUrl:(NSString *)url
          error:(NSError * _Nullable * _Nullable)error;

/// Terminates the application identified by `bundleId` inside a bounded
/// `FBXCAXClientProxy.withApplicationStateTimeout:` scope and clears cached PID readiness.
/// Returns `NO` with `error` populated on exception or timeout.
+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                 timeout:(NSTimeInterval)timeout
                                   error:(NSError * _Nullable * _Nullable)error;

/// Clears in-memory confirmed-ready PID cache (called on `/landing`).
+ (void)resetCachedReadinessState;

@end

NS_ASSUME_NONNULL_END
