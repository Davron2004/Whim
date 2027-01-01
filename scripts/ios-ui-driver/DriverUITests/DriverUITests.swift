import XCTest

// Command-polling UI driver. Reads lines from DIR/cmd.txt ("<id> <verb> <args...>") and writes DIR/res-<id>.txt.
// DIR comes from Config.swift, which gen.rb writes when the project is generated.
let appBundleId = "com.anycognition.whim"

// Touches through any number of points, one or more fingers, posted straight to the event synthesizer: unlike XCUITest's
// own gestures they don't wait for the app to go idle, which a running mini-app never does. Private XCTest API, looked up
// by name. `arg` is "x y t x y t ...": screen points and seconds from the start; "|" separates fingers.
func touchPath(_ arg: String) -> String {
    typealias Point = @convention(c) (AnyObject, Selector, CGPoint, Double) -> Void
    typealias InitPath = @convention(c) (AnyObject, Selector, CGPoint, Double) -> Unmanaged<AnyObject>
    typealias InitRecord = @convention(c) (AnyObject, Selector, NSString, Int) -> Unmanaged<AnyObject>
    typealias Lift = @convention(c) (AnyObject, Selector, Double) -> Void
    typealias SetSize = @convention(c) (AnyObject, Selector, CGSize) -> Void
    typealias Done = @convention(block) (Bool, NSError?) -> Void
    typealias Send = @convention(c) (AnyObject, Selector, AnyObject, @escaping Done) -> Void
    func method<T>(_ c: AnyClass?, _ name: String, _ type: T.Type) -> (T, Selector)? {
        let sel = NSSelectorFromString(name)
        guard let m = class_getInstanceMethod(c, sel) else { return nil }
        return (unsafeBitCast(method_getImplementation(m), to: type), sel)
    }
    func alloc(_ c: AnyClass) -> AnyObject { (c as AnyObject).perform(NSSelectorFromString("alloc"))!.takeUnretainedValue() }
    guard let pathClass = NSClassFromString("XCPointerEventPath"), let recordClass = NSClassFromString("XCSynthesizedEventRecord"),
          let (initPath, initPathSel) = method(pathClass, "initForTouchAtPoint:offset:", InitPath.self),
          let (move, moveSel) = method(pathClass, "moveToPoint:atOffset:", Point.self),
          let (lift, liftSel) = method(pathClass, "liftUpAtOffset:", Lift.self),
          let (initRecord, initRecordSel) = method(recordClass, "initWithName:interfaceOrientation:", InitRecord.self),
          let (setSize, setSizeSel) = method(recordClass, "setParentWindowSize:", SetSize.self),
          let synthesizer = (XCUIDevice.shared as AnyObject).perform(NSSelectorFromString("eventSynthesizer"))?.takeUnretainedValue(),
          let (send, sendSel) = method(type(of: synthesizer), "synthesizeEvent:completion:", Send.self)
    else { return "failed: this Xcode's XCTest has no such private API" }
    let record = initRecord(alloc(recordClass), initRecordSel, "path", 1).takeUnretainedValue()
    setSize(record, setSizeSel, XCUIApplication(bundleIdentifier: "com.apple.springboard").frame.size)
    for finger in arg.split(separator: "|") {
        let n = finger.split(separator: " ").compactMap { Double($0) }
        guard n.count >= 6, n.count % 3 == 0 else { return "usage: path x y t x y t ... [| the next finger's points]" }
        let path = initPath(alloc(pathClass), initPathSel, CGPoint(x: n[0], y: n[1]), n[2]).takeUnretainedValue()
        for i in stride(from: 3, to: n.count, by: 3) { move(path, moveSel, CGPoint(x: n[i], y: n[i + 1]), n[i + 2]) }
        lift(path, liftSel, n[n.count - 1] + 0.01)
        _ = record.perform(NSSelectorFromString("addPointerEventPath:"), with: path)
    }
    let finished = DispatchSemaphore(value: 0)
    var out = "ok"
    send(synthesizer, sendSel, record) { ok, error in
        if !ok || error != nil { out = "failed: \(error?.localizedDescription ?? "no reason given")" }
        finished.signal()
    }
    return finished.wait(timeout: .now() + 30) == .success ? out : "failed: timed out"
}

final class DriverUITests: XCTestCase {
    var app: XCUIApplication!
    func write(_ id: String, _ s: String) { try? s.write(toFile: "\(DIR)/res-\(id).txt", atomically: true, encoding: .utf8) }

    func find(_ label: String) -> XCUIElement {
        let exact = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR identifier == %@", label, label)).firstMatch
        if exact.exists { return exact }
        let p = NSPredicate(format: "label == %@ OR identifier == %@ OR label CONTAINS %@", label, label, label)
        return app.descendants(matching: .any).matching(p).firstMatch
    }
    func coord(_ x: Double, _ y: Double) -> XCUICoordinate {
        return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    // One snapshot walk. Enumerating elements with queries kills the XCUITest loop on a WebView screen.
    func labels() -> String {
        if app.state != .runningForeground { return "app-not-foreground state=\(app.state.rawValue)" }
        guard let snap = try? app.snapshot() else { return "no-snapshot" }
        let wanted: [XCUIElement.ElementType] = [.button, .staticText, .other, .textView, .textField]
        var lines: [String] = []
        func walk(_ s: XCUIElementSnapshot) {
            if !s.label.isEmpty, wanted.contains(s.elementType) {
                let f = s.frame
                lines.append("\(s.elementType.rawValue) [\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))] \(s.label.prefix(70))")
            }
            for c in s.children { walk(c) }
        }
        walk(snap)
        return lines.joined(separator: "\n")
    }

    func run(_ verb: String, _ arg: String, _ nums: [Double]) -> String {
        var out = "ok"
        switch verb {
        case "launch": app.launch()
        case "activate": app.activate()
        case "terminate": app.terminate()
        case "tapText":
            let e = find(arg); if e.waitForExistence(timeout: 5) { e.tap() } else { out = "notfound" }
        case "longText":
            let e = find(arg); if e.waitForExistence(timeout: 5) { e.press(forDuration: 1.0) } else { out = "notfound" }
        case "tap": coord(nums[0], nums[1]).tap()
        case "long": coord(nums[0], nums[1]).press(forDuration: nums.count > 2 ? nums[2] : 1.0)
        case "drag": coord(nums[0], nums[1]).press(forDuration: 0.1, thenDragTo: coord(nums[2], nums[3]))
        case "path": out = touchPath(arg)
        case "type": app.typeText(arg)
        case "exists": out = find(arg).exists ? "yes" : "no"
        case "hittable":
            let e = find(arg)
            if !e.exists { out = "notfound" } else { out = e.isHittable ? "hittable" : "not-hittable" }
        case "waitFor": out = find(arg).waitForExistence(timeout: 6) ? "yes" : "no"
        case "dump": out = app.debugDescription
        case "labels": out = labels()
        case "frame": let e = find(arg); out = e.exists ? "\(e.frame)" : "notfound"
        case "wait": usleep(UInt32((nums.first ?? 1) * 1_000_000))
        default: out = "unknown verb"
        }
        return out
    }

    func testDrive() throws {
        continueAfterFailure = true
        app = XCUIApplication(bundleIdentifier: appBundleId)
        var done = Set<String>()
        let needed = ["tap": 2, "long": 2, "drag": 4]
        write("ready", "ready")
        while !FileManager.default.fileExists(atPath: "\(DIR)/stop") {
            guard let txt = try? String(contentsOfFile: "\(DIR)/cmd.txt", encoding: .utf8) else { usleep(200_000); continue }
            for line in txt.split(separator: "\n") {
                let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true).map(String.init)
                guard parts.count >= 2 else { continue }
                let id = parts[0]; if done.contains(id) { continue }; done.insert(id)
                let verb = parts[1]; let arg = parts.count > 2 ? parts[2] : ""
                let nums = arg.split(separator: " ").compactMap { Double($0) }
                if nums.count < (needed[verb] ?? 0) { write(id, "usage: \(verb) needs \(needed[verb] ?? 0) numbers"); continue }
                write(id, run(verb, arg, nums))
            }
            usleep(150_000)
        }
        write("stopped", "stopped")
    }
}
