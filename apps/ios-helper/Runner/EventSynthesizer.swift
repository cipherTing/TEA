import CoreGraphics
import Foundation
import ObjectiveC.runtime
import TeaIosCore
import XCTest

/// Unified single-channel event synthesizer backed by `XCPointerEventPath`,
/// `XCSynthesizedEventRecord`, and `XCTRunnerDaemonSession.synthesizeEvent:completion:`.
///
/// Bypasses XCTest's animation quiescence waits while maintaining honest single-channel
/// error reporting (missing runtime selectors throw `.internalError` with zero silent fallback).
@MainActor
internal final class EventSynthesizer {
    private static let textInputTypingSpeed: UInt64 = 30

    private typealias AllocFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>?
    private typealias Init0Fn = @convention(c) (UnsafeMutableRawPointer, Selector) -> Unmanaged<NSObject>?
    private typealias InitNameFn = @convention(c) (UnsafeMutableRawPointer, Selector, NSString) -> Unmanaged<NSObject>?
    private typealias InitNameOrientationFn = @convention(c) (UnsafeMutableRawPointer, Selector, NSString, Int) -> Unmanaged<NSObject>?
    private typealias InitTouchFn = @convention(c) (UnsafeMutableRawPointer, Selector, CGPoint, TimeInterval) -> Unmanaged<NSObject>?
    private typealias MoveToPointFn = @convention(c) (NSObject, Selector, CGPoint, TimeInterval) -> Void
    private typealias LiftUpFn = @convention(c) (NSObject, Selector, TimeInterval) -> Void
    private typealias TypeTextFn = @convention(c) (NSObject, Selector, NSString, TimeInterval, UInt64, Bool) -> Void
    private typealias AddPathFn = @convention(c) (NSObject, Selector, NSObject) -> Void
    private typealias SharedSessionFn = @convention(c) (AnyClass, Selector) -> Unmanaged<NSObject>?
    private typealias SynthesizeEventFn = @convention(c) (
        NSObject,
        Selector,
        NSObject,
        @escaping @convention(block) (ObjCBool, NSError?) -> Void
    ) -> Unmanaged<AnyObject>?

    /// Synthesizes a portrait-space touch tap, press-and-hold, or swipe path directly through
    /// `XCTRunnerDaemonSession.synthesizeEvent:completion:`.
    ///
    /// IMPORTANT: `-[XCPointerEventPath initForTouchAtPoint:offset:]` already injects the touch-down
    /// pointer event at `offset = 0.0`. Never call `pressDownAtOffset:` after initializing with it.
    func synthesizePointerGesture(_ plan: PointerGesturePlan, name: String) async throws {
        guard let pathClass = NSClassFromString("XCPointerEventPath") as? NSObject.Type,
              let recordClass = NSClassFromString("XCSynthesizedEventRecord") as? NSObject.Type
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest pointer event synthesis classes are unavailable on this runtime."
            )
        }

        let allocSel = NSSelectorFromString("alloc")
        let initTouchSel = NSSelectorFromString("initForTouchAtPoint:offset:")
        let moveToPointSel = NSSelectorFromString("moveToPoint:atOffset:")
        let liftUpSel = NSSelectorFromString("liftUpAtOffset:")
        let initRecordOrientationSel = NSSelectorFromString("initWithName:interfaceOrientation:")
        let addPathSel = NSSelectorFromString("addPointerEventPath:")

        guard let pathAllocMethod = class_getClassMethod(pathClass, allocSel),
              let pathInitTouchMethod = class_getInstanceMethod(pathClass, initTouchSel),
              let pathMoveMethod = class_getInstanceMethod(pathClass, moveToPointSel),
              let pathLiftMethod = class_getInstanceMethod(pathClass, liftUpSel),
              let recordAllocMethod = class_getClassMethod(recordClass, allocSel),
              let recordInitMethod = class_getInstanceMethod(recordClass, initRecordOrientationSel),
              let recordAddMethod = class_getInstanceMethod(recordClass, addPathSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest pointer event synthesis selectors are unavailable on this runtime."
            )
        }

        let pathAllocImp = unsafeBitCast(method_getImplementation(pathAllocMethod), to: AllocFn.self)
        let pathInitTouchImp = unsafeBitCast(method_getImplementation(pathInitTouchMethod), to: InitTouchFn.self)
        let pathMoveImp = unsafeBitCast(method_getImplementation(pathMoveMethod), to: MoveToPointFn.self)
        let pathLiftImp = unsafeBitCast(method_getImplementation(pathLiftMethod), to: LiftUpFn.self)

        let startPoint = CGPoint(x: plan.startPt.x, y: plan.startPt.y)
        guard let rawPath = pathAllocImp(pathClass, allocSel),
              let initPath = pathInitTouchImp(rawPath.toOpaque(), initTouchSel, startPoint, 0.0)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCPointerEventPath for pointer gesture."
            )
        }
        let pathObj = initPath.takeRetainedValue()

        if let endPt = plan.endPt, let moveOffset = plan.moveOffsetSec {
            pathMoveImp(pathObj, moveToPointSel, CGPoint(x: endPt.x, y: endPt.y), moveOffset)
        }
        pathLiftImp(pathObj, liftUpSel, plan.liftOffsetSec)

        let recordAllocImp = unsafeBitCast(method_getImplementation(recordAllocMethod), to: AllocFn.self)
        let recordInitImp = unsafeBitCast(method_getImplementation(recordInitMethod), to: InitNameOrientationFn.self)
        let recordAddImp = unsafeBitCast(method_getImplementation(recordAddMethod), to: AddPathFn.self)

        guard let rawRecord = recordAllocImp(recordClass, allocSel),
              let initRecord = recordInitImp(
                rawRecord.toOpaque(),
                initRecordOrientationSel,
                name as NSString,
                plan.portraitInterfaceOrientation
              )
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCSynthesizedEventRecord for pointer gesture."
            )
        }
        let recordObj = initRecord.takeRetainedValue()
        recordAddImp(recordObj, addPathSel, pathObj)

        try await dispatchEventRecord(recordObj, operationLabel: "Pointer event synthesis")
    }

    /// Dispatches keyboard input directly via XCTest's event synthesizer in a single shot
    /// (mirrors WDA `FBTypeText` / Maestro `PointerEventPath.pathForTextInput` without splitting).
    func synthesizeTextInput(_ text: String) async throws {
        guard !text.isEmpty else { return }

        guard let pathClass = NSClassFromString("XCPointerEventPath") as? NSObject.Type,
              let recordClass = NSClassFromString("XCSynthesizedEventRecord") as? NSObject.Type
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest keyboard event synthesis classes are unavailable on this runtime."
            )
        }

        let allocSel = NSSelectorFromString("alloc")
        let initTextSel = NSSelectorFromString("initForTextInput")
        let typeTextSel = NSSelectorFromString("typeText:atOffset:typingSpeed:shouldRedact:")
        let initRecordSel = NSSelectorFromString("initWithName:")
        let addPathSel = NSSelectorFromString("addPointerEventPath:")

        guard let pathAllocMethod = class_getClassMethod(pathClass, allocSel),
              let pathInitMethod = class_getInstanceMethod(pathClass, initTextSel),
              let pathTypeMethod = class_getInstanceMethod(pathClass, typeTextSel),
              let recordAllocMethod = class_getClassMethod(recordClass, allocSel),
              let recordInitMethod = class_getInstanceMethod(recordClass, initRecordSel),
              let recordAddMethod = class_getInstanceMethod(recordClass, addPathSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest keyboard event synthesis selectors are unavailable on this runtime."
            )
        }

        let pathAllocImp = unsafeBitCast(method_getImplementation(pathAllocMethod), to: AllocFn.self)
        let pathInitImp = unsafeBitCast(method_getImplementation(pathInitMethod), to: Init0Fn.self)
        let pathTypeImp = unsafeBitCast(method_getImplementation(pathTypeMethod), to: TypeTextFn.self)
        guard let rawPath = pathAllocImp(pathClass, allocSel),
              let initPath = pathInitImp(rawPath.toOpaque(), initTextSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCPointerEventPath for text input."
            )
        }
        let pathObj = initPath.takeRetainedValue()
        pathTypeImp(pathObj, typeTextSel, text as NSString, 0.0, Self.textInputTypingSpeed, false)

        let recordAllocImp = unsafeBitCast(method_getImplementation(recordAllocMethod), to: AllocFn.self)
        let recordInitImp = unsafeBitCast(method_getImplementation(recordInitMethod), to: InitNameFn.self)
        let recordAddImp = unsafeBitCast(method_getImplementation(recordAddMethod), to: AddPathFn.self)
        guard let rawRecord = recordAllocImp(recordClass, allocSel),
              let initRecord = recordInitImp(rawRecord.toOpaque(), initRecordSel, "TEA Text Input" as NSString)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCSynthesizedEventRecord for text input."
            )
        }
        let recordObj = initRecord.takeRetainedValue()
        recordAddImp(recordObj, addPathSel, pathObj)

        try await dispatchEventRecord(recordObj, operationLabel: "Keyboard event synthesis")
    }

    // MARK: - Shared Daemon Session Dispatch

    private func dispatchEventRecord(_ recordObj: NSObject, operationLabel: String) async throws {
        let eventSynthesizerSel = NSSelectorFromString("eventSynthesizer")
        let sharedSessionSel = NSSelectorFromString("sharedSession")
        let synthesizeSel = NSSelectorFromString("synthesizeEvent:completion:")

        var synthesizerObj: NSObject?
        let sharedDevice = XCUIDevice.shared as NSObject
        if sharedDevice.responds(to: eventSynthesizerSel),
           let synth = sharedDevice.perform(eventSynthesizerSel)?.takeUnretainedValue() as? NSObject
        {
            synthesizerObj = synth
        }
        if synthesizerObj == nil,
           let sessionClass = NSClassFromString("XCTRunnerDaemonSession") as? NSObject.Type,
           let sharedSessionMethod = class_getClassMethod(sessionClass, sharedSessionSel)
        {
            let sharedSessionImp = unsafeBitCast(
                method_getImplementation(sharedSessionMethod),
                to: SharedSessionFn.self
            )
            synthesizerObj = sharedSessionImp(sessionClass, sharedSessionSel)?.takeUnretainedValue()
        }

        guard let targetSynthesizer = synthesizerObj,
              let synthesizeMethod = class_getInstanceMethod(type(of: targetSynthesizer), synthesizeSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest event synthesizer does not implement synthesizeEvent:completion:."
            )
        }
        let synthesizeImp = unsafeBitCast(
            method_getImplementation(synthesizeMethod),
            to: SynthesizeEventFn.self
        )

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let resumeLock = NSLock()
            var resumed = false
            _ = synthesizeImp(targetSynthesizer, synthesizeSel, recordObj) { success, error in
                resumeLock.lock()
                let shouldResume = !resumed
                resumed = true
                resumeLock.unlock()
                guard shouldResume else { return }
                if let error {
                    continuation.resume(
                        throwing: HelperCommandError(
                            code: .internalError,
                            message: "\(operationLabel) failed: \(error.localizedDescription)"
                        )
                    )
                } else if !success.boolValue {
                    continuation.resume(
                        throwing: HelperCommandError(
                            code: .internalError,
                            message: "\(operationLabel) did not succeed."
                        )
                    )
                } else {
                    continuation.resume()
                }
            }
        }
    }
}
