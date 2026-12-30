import Foundation
import EventKit
import AppKit

struct DueComponentsOut: Codable {
    let y: Int
    let m: Int
    let d: Int
    let h: Int?
    let mn: Int?
    let hasTime: Bool
}

struct ReminderOut: Codable {
    let id: String
    let name: String
    let completed: Bool
    let body: String
    let dueComponents: DueComponentsOut?
    let remindMeDate: String?
    let modificationDate: String?
    let completionDate: String?
}

struct WritePatch: Codable {
    let listName: String
    let op: String // "update" | "create"
    let id: String?
    let expectedName: String?
    let setName: String?
    let setCompleted: Bool?
    let setBody: String?
    let clearDueDate: Bool?
    let setDueDate: String? // YYYY-MM-DD
}

func emitJSON(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
    }
    fflush(stdout)
}

func isoString(_ date: Date?) -> String? {
    guard let d = date else { return nil }
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fmt.string(from: d)
}

func authStatusCode() -> Int {
    return EKEventStore.authorizationStatus(for: .reminder).rawValue
}

func isAuthorized(_ code: Int) -> Bool {
    // macOS 14+: fullAccess == 3 (legacy authorized == 3)
    return code == 3
}

func formatReminder(_ r: EKReminder) -> [String: Any] {
    var dueDict: Any = NSNull()
    if let dc = r.dueDateComponents,
       let y = dc.year, let m = dc.month, let d = dc.day,
       y > 0 && y < 9999 && m > 0 && d > 0 {
        let h = dc.hour
        let mn = dc.minute
        let hasTime = (h != nil && mn != nil && h! >= 0 && h! < 24 && mn! >= 0 && mn! < 60)
        dueDict = [
            "y": y,
            "m": m,
            "d": d,
            "h": hasTime ? (h! as Any) : NSNull(),
            "mn": hasTime ? (mn! as Any) : NSNull(),
            "hasTime": hasTime
        ]
    }
    var alarmIso: Any = NSNull()
    if let alarms = r.alarms, let first = alarms.first, let ad = first.absoluteDate {
        alarmIso = isoString(ad) ?? NSNull()
    }
    return [
        "id": "x-apple-reminder://\(r.calendarItemIdentifier)",
        "name": r.title ?? "",
        "completed": r.isCompleted,
        "body": r.notes ?? "",
        "dueComponents": dueDict,
        "remindMeDate": alarmIso,
        "modificationDate": isoString(r.lastModifiedDate) ?? NSNull(),
        "completionDate": isoString(r.completionDate) ?? NSNull()
    ]
}

func writeOptionalOutput(_ dict: [String: Any], outputFile: String?) {
    if let outPath = outputFile,
       let data = try? JSONSerialization.data(withJSONObject: dict, options: []) {
        try? data.write(to: URL(fileURLWithPath: outPath))
    }
}

func handleRemindersStatus(outputFile: String?) {
    let bundle = Bundle.main
    let code = authStatusCode()
    let dict: [String: Any] = [
        "ok": true,
        "authStatus": code,
        "authorized": isAuthorized(code),
        "bundleId": bundle.bundleIdentifier ?? "",
        "bundleName": (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
            ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? "",
        "executablePath": CommandLine.arguments.first ?? "",
        "pid": ProcessInfo.processInfo.processIdentifier,
        "ppid": getppid()
    ]
    writeOptionalOutput(dict, outputFile: outputFile)
    emitJSON(dict)
}

func handleRemindersRead(listName: String, outputFile: String?) {
    func finish(_ dict: [String: Any]) {
        writeOptionalOutput(dict, outputFile: outputFile)
        emitJSON(dict)
    }

    let code = authStatusCode()
    if !isAuthorized(code) {
        finish(["ok": false, "error": "permission_denied", "authStatus": code, "pid": ProcessInfo.processInfo.processIdentifier, "ppid": getppid()])
        return
    }
    let store = EKEventStore()
    let cals = store.calendars(for: .reminder)
    guard let target = cals.first(where: { $0.title == listName }) else {
        finish(["ok": false, "error": "list_not_found", "listName": listName, "authStatus": code])
        return
    }
    let pred = store.predicateForReminders(in: [target])
    let sem = DispatchSemaphore(value: 0)
    var items: [[String: Any]] = []
    store.fetchReminders(matching: pred) { rems in
        if let rems = rems {
            items = rems.map(formatReminder)
        }
        sem.signal()
    }
    let waitRes = sem.wait(timeout: .now() + .seconds(8))
    if waitRes == .timedOut {
        finish(["ok": false, "error": "timeout", "authStatus": code])
        return
    }
    finish([
        "ok": true,
        "listName": listName,
        "authStatus": code,
        "itemCount": items.count,
        "pid": ProcessInfo.processInfo.processIdentifier,
        "ppid": getppid(),
        "items": items
    ])
}

func handleRemindersAuth(outputFile: String?) {
    func finish(_ dict: [String: Any]) {
        writeOptionalOutput(dict, outputFile: outputFile)
        emitJSON(dict)
    }

    let bundle = Bundle.main
    let bundleId = bundle.bundleIdentifier ?? ""
    let bundleName = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? ""
    let pid = ProcessInfo.processInfo.processIdentifier
    let ppid = getppid()

    let before = authStatusCode()
    if isAuthorized(before) {
        finish([
            "ok": true,
            "alreadyAuthorized": true,
            "authStatus": before,
            "bundleId": bundleId,
            "bundleName": bundleName,
            "pid": pid,
            "ppid": ppid
        ])
        return
    }
    if before == 1 || before == 2 {
        finish([
            "ok": false,
            "error": "denied_or_restricted",
            "authStatus": before,
            "bundleId": bundleId,
            "bundleName": bundleName,
            "pid": pid,
            "ppid": ppid
        ])
        return
    }

    // 显式以 accessory 身份完成 AppKit/WindowServer 签到，确保原生 TCC 提醒弹窗可靠弹出且不占 Dock。
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()

    let store = EKEventStore()
    let lock = NSLock()
    var done = false
    var granted = false
    var errMsg: String? = nil

    let complete: (Bool, Error?) -> Void = { g, err in
        lock.lock()
        granted = g
        errMsg = err?.localizedDescription
        done = true
        lock.unlock()
        DispatchQueue.main.async {
            CFRunLoopStop(CFRunLoopGetMain())
        }
    }

    if #available(macOS 14.0, *) {
        store.requestFullAccessToReminders(completion: complete)
    } else {
        store.requestAccess(to: .reminder, completion: complete)
    }

    let deadline = Date().addingTimeInterval(45.0)
    while Date() < deadline {
        lock.lock()
        let isDone = done
        lock.unlock()
        if isDone { break }
        if let event = app.nextEvent(matching: .any, until: Date().addingTimeInterval(0.05), inMode: .default, dequeue: true) {
            app.sendEvent(event)
        }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }

    lock.lock()
    let finalDone = done
    let finalGranted = granted
    let finalErr = errMsg
    lock.unlock()

    let after = authStatusCode()
    if !finalDone {
        finish([
            "ok": false,
            "error": "timeout",
            "authStatus": after,
            "bundleId": bundleId,
            "bundleName": bundleName,
            "pid": pid,
            "ppid": ppid
        ])
        return
    }
    var out: [String: Any] = [
        "ok": finalGranted && isAuthorized(after),
        "granted": finalGranted,
        "authStatus": after,
        "bundleId": bundleId,
        "bundleName": bundleName,
        "pid": pid,
        "ppid": ppid
    ]
    if let finalErr = finalErr { out["errMsg"] = finalErr }
    finish(out)
}

func parseYMDComponents(_ ymd: String) -> DateComponents? {
    let parts = ymd.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3, parts[0] > 1990, parts[1] >= 1, parts[1] <= 12, parts[2] >= 1, parts[2] <= 31 else {
        return nil
    }
    var dc = DateComponents()
    dc.calendar = Calendar(identifier: .gregorian)
    dc.timeZone = TimeZone(identifier: "Asia/Shanghai")
    dc.year = parts[0]
    dc.month = parts[1]
    dc.day = parts[2]
    return dc
}

func handleRemindersWrite() {
    let code = authStatusCode()
    if !isAuthorized(code) {
        emitJSON(["ok": false, "error": "permission_denied", "authStatus": code])
        return
    }
    let stdinData = FileHandle.standardInput.readDataToEndOfFile()
    guard let patch = try? JSONDecoder().decode(WritePatch.self, from: stdinData) else {
        emitJSON(["ok": false, "error": "invalid_payload"])
        return
    }
    let store = EKEventStore()
    let cals = store.calendars(for: .reminder)
    guard let targetCal = cals.first(where: { $0.title == patch.listName }) else {
        emitJSON(["ok": false, "error": "list_not_found", "listName": patch.listName])
        return
    }

    if patch.op == "create" {
        guard let name = patch.setName, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            emitJSON(["ok": false, "error": "missing_name"])
            return
        }
        // 写前查重：同清单禁止重复标题
        let pred = store.predicateForReminders(in: [targetCal])
        let sem = DispatchSemaphore(value: 0)
        var existingSame = false
        store.fetchReminders(matching: pred) { rems in
            existingSame = (rems ?? []).contains(where: { ($0.title ?? "") == name })
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .seconds(8))
        if existingSame {
            emitJSON(["ok": false, "error": "duplicate_title"])
            return
        }
        let rem = EKReminder(eventStore: store)
        rem.calendar = targetCal
        rem.title = name
        if let body = patch.setBody { rem.notes = body }
        if let ymd = patch.setDueDate, let dc = parseYMDComponents(ymd) {
            rem.dueDateComponents = dc
        }
        do {
            try store.save(rem, commit: true)
            let readback = (store.calendarItem(withIdentifier: rem.calendarItemIdentifier) as? EKReminder) ?? rem
            emitJSON(["ok": true, "op": "create", "reminder": formatReminder(readback)])
        } catch {
            emitJSON(["ok": false, "error": "save_failed", "detail": error.localizedDescription])
        }
        return
    }

    if patch.op == "update" {
        guard let rawId = patch.id, rawId.hasPrefix("x-apple-reminder://") else {
            emitJSON(["ok": false, "error": "invalid_id"])
            return
        }
        let cleanId = String(rawId.dropFirst("x-apple-reminder://".count))
        guard let item = store.calendarItem(withIdentifier: cleanId) as? EKReminder else {
            emitJSON(["ok": false, "error": "reminder_not_found"])
            return
        }
        guard item.calendar?.calendarIdentifier == targetCal.calendarIdentifier else {
            emitJSON(["ok": false, "error": "calendar_mismatch"])
            return
        }
        if let expName = patch.expectedName, (item.title ?? "") != expName {
            emitJSON(["ok": false, "error": "snapshot_mismatch", "actualName": item.title ?? ""])
            return
        }
        let beforeObj = formatReminder(item)
        if let newName = patch.setName { item.title = newName }
        if let comp = patch.setCompleted {
            item.isCompleted = comp
            if !comp { item.completionDate = nil }
        }
        if let newBody = patch.setBody { item.notes = newBody }
        if patch.clearDueDate == true {
            item.dueDateComponents = nil
        } else if let ymd = patch.setDueDate, let dc = parseYMDComponents(ymd) {
            item.dueDateComponents = dc
        }
        do {
            try store.save(item, commit: true)
            let freshStore = EKEventStore()
            let readback = (freshStore.calendarItem(withIdentifier: cleanId) as? EKReminder) ?? item
            emitJSON(["ok": true, "op": "update", "before": beforeObj, "after": formatReminder(readback)])
        } catch {
            emitJSON(["ok": false, "error": "save_failed", "detail": error.localizedDescription])
        }
        return
    }

    emitJSON(["ok": false, "error": "unsupported_op"])
}

func runServerSupervisor() -> Never {
    let env = ProcessInfo.processInfo.environment
    guard let nodeBin = env["BOARD_NODE_BIN"], let workDir = env["BOARD_WORK_DIR"] else { exit(1) }
    let serverEntry = env["BOARD_SERVER_ENTRY"] ?? "\(workDir)/src/server.mjs"

    let child = Process()
    child.executableURL = URL(fileURLWithPath: nodeBin)
    child.arguments = [serverEntry]
    child.currentDirectoryURL = URL(fileURLWithPath: workDir)
    var childEnv = env
    childEnv["BOARD_APP_LAUNCHED"] = "1"
    child.environment = childEnv

    let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    signal(SIGTERM, SIG_IGN)
    sigTermSrc.setEventHandler {
        if child.isRunning { child.terminate() }
    }
    sigTermSrc.resume()

    let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    signal(SIGINT, SIG_IGN)
    sigIntSrc.setEventHandler {
        if child.isRunning { child.terminate() }
    }
    sigIntSrc.resume()

    do {
        try child.run()
        child.waitUntilExit()
        exit(child.terminationStatus)
    } catch {
        fputs("[个人工作看板] failed to spawn node server: \(error.localizedDescription)\n", stderr)
        exit(1)
    }
}

func handleReloadLaunchAgent() {
    // 仅允许重载固定的本看板 LaunchAgent，在独立 LaunchServices 作业中执行，避免被 bootout 自杀中断。
    let uid = String(getuid())
    let label = "local.workboard.work-board"
    let plist = (NSHomeDirectory() as NSString).appendingPathComponent("Library/LaunchAgents/\(label).plist")
    guard FileManager.default.fileExists(atPath: plist) else {
        exit(1)
    }
    func runLaunchctl(_ arguments: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = arguments
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
        p.waitUntilExit()
    }
    Thread.sleep(forTimeInterval: 0.35)
    runLaunchctl(["bootout", "gui/\(uid)/\(label)"])
    Thread.sleep(forTimeInterval: 0.4)
    runLaunchctl(["enable", "gui/\(uid)/\(label)"])
    runLaunchctl(["bootstrap", "gui/\(uid)", plist])
    exit(0)
}

func extractFlagValue(_ args: [String], flag: String) -> String? {
    if let idx = args.firstIndex(of: flag), idx + 1 < args.count {
        return args[idx + 1]
    }
    return nil
}

let args = Array(CommandLine.arguments.dropFirst())
let outFile = extractFlagValue(args, flag: "--out")

if args.contains("--reminders-status") {
    handleRemindersStatus(outputFile: outFile)
    exit(0)
} else if let idx = args.firstIndex(of: "--reminders-read") {
    let nextArg = (idx + 1 < args.count && !args[idx + 1].hasPrefix("--")) ? args[idx + 1] : "Workboard Tasks"
    handleRemindersRead(listName: nextArg, outputFile: outFile)
    exit(0)
} else if args.contains("--reminders-auth") {
    handleRemindersAuth(outputFile: outFile)
    exit(0)
} else if args.contains("--reminders-write") {
    handleRemindersWrite()
    exit(0)
} else if args.contains("--reload-launchagent") {
    handleReloadLaunchAgent()
} else {
    runServerSupervisor()
}
