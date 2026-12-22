import Foundation
import UIKit

@objc
final class EventRecord: NSObject {
    let eventRecord: NSObject
    static let defaultTapDuration = 0.1

    enum Style: String {
        case singeFinger = "Single-Finger Touch Action"
        case multiFinger = "Multi-Finger Touch Action"
    }

    init(orientation: UIInterfaceOrientation, style: Style = .singeFinger) {
        eventRecord = objc_lookUpClass("XCSynthesizedEventRecord")?.alloc()
            .perform(
                NSSelectorFromString("initWithName:interfaceOrientation:"),
                with: style.rawValue,
                with: orientation
            )
            .takeUnretainedValue() as! NSObject
    }

    func addPointerTouchEvent(at point: CGPoint, touchUpAfter: TimeInterval?) -> Self {
        var path = PointerEventPath.pathForTouch(at: point)
        path.offset += touchUpAfter ?? Self.defaultTapDuration
        path.liftUp()
        return add(path)
    }

    func addSwipeEvent(start: CGPoint, end: CGPoint, duration: TimeInterval) -> Self {
        var path = PointerEventPath.pathForTouch(at: start)
        path.offset += Self.defaultTapDuration
        path.moveTo(point: end)
        path.offset += duration
        path.liftUp()
        return add(path)
    }

    func addDragEvent(start: CGPoint, end: CGPoint, holdDuration: TimeInterval, dragDuration: TimeInterval) -> Self {
        // 1. Touch down at start point
        var path = PointerEventPath.pathForTouch(at: start)
        // 2. Hold at start point (long press to "pick up")
        path.offset += holdDuration
        // 3. Move slowly to end point
        path.moveTo(point: end)
        path.offset += dragDuration
        // 4. Lift finger (release/drop)
        path.liftUp()
        return add(path)
    }

    /// One finger: down at the first place at its time, at each later place at
    /// that place's time, up at `liftAt`.
    func addTouchPath(_ places: [(point: CGPoint, at: TimeInterval)], liftAt: TimeInterval) -> Self {
        var path = PointerEventPath.pathForTouch(at: places[0].point, offset: places[0].at)
        for place in places.dropFirst() {
            path.offset = place.at
            path.moveTo(point: place.point)
        }
        path.offset = liftAt
        path.liftUp()
        return add(path)
    }

    func add(_ path: PointerEventPath) -> Self {
        let selector = NSSelectorFromString("addPointerEventPath:")
        let imp = eventRecord.method(for: selector)
        typealias Method = @convention(c) (NSObject, Selector, NSObject) -> ()
        let method = unsafeBitCast(imp, to: Method.self)
        method(eventRecord, selector, path.path)
        return self
    }
}
