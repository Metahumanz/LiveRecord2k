import AppKit
import Darwin

private let files = FileManager.default

private func swapBundles(_ candidate: URL, _ installed: URL) throws {
    guard renameatx_np(AT_FDCWD, candidate.path, AT_FDCWD, installed.path, UInt32(RENAME_SWAP)) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

private struct Ready: Decodable {
    let url: URL
    let openBrowser: Bool
}

private struct Update: Decodable {
    let staging: String
    let version: String
    let packagePath: String

    var stagingDirectory: URL { URL(fileURLWithPath: staging, isDirectory: true) }
}

final class Launcher: NSObject, NSApplicationDelegate {
    private let bundle = Bundle.main.bundleURL.resolvingSymlinksInPath()
    private let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var dataDirectory: URL!
    private var sessionDirectory: URL?
    private var logFile: URL!
    private var lockFile: Int32 = -1
    private var child: Process?
    private var readyTimer: Timer?
    private var address: URL?
    private var openRequested = false
    private var quitRequested = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenu()
        do {
            try launchService()
        } catch {
            showError("无法启动哔哩录播 2K", error.localizedDescription)
            NSApp.terminate(nil)
        }
    }

    private func setupMenu() {
        let image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "哔哩录播 2K")
        image?.isTemplate = true
        status.button?.image = image
        status.button?.toolTip = "哔哩录播 2K"
        let menu = NSMenu()
        menu.addItem(withTitle: "打开哔哩录播 2K", action: #selector(openWebUI), keyEquivalent: "")
        menu.addItem(withTitle: "打开后台日志", action: #selector(openLog), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出哔哩录播 2K", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        status.menu = menu
    }

    private func launchService() throws {
        var environment = ProcessInfo.processInfo.environment
        let home = files.homeDirectoryForCurrentUser
        let applicationSupport = home.appendingPathComponent("Library/Application Support")
        let legacyConfig = environment["XDG_CONFIG_HOME"].map { URL(fileURLWithPath: $0) } ??
            home.appendingPathComponent(".config")
        let configRoot = environment["BILI_RECORD_CONFIG_DIR"].map { URL(fileURLWithPath: $0) } ??
            (!hasSettings(applicationSupport) && hasSettings(legacyConfig) ? legacyConfig : applicationSupport)
        dataDirectory = configRoot.appendingPathComponent("BiliRecord2K")
        try files.createDirectory(at: dataDirectory, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        lockFile = open(dataDirectory.appendingPathComponent("desktop.lock").path,
                        O_WRONLY | O_CREAT | O_CLOEXEC, 0o600)
        guard lockFile >= 0, flock(lockFile, LOCK_EX | LOCK_NB) == 0 else {
            throw CocoaError(.fileLocking, userInfo: [NSLocalizedDescriptionKey: "此配置目录已有一个录制服务在运行。"])
        }
        let session = files.temporaryDirectory.appendingPathComponent("bilirecord2k-" + UUID().uuidString)
        try files.createDirectory(at: session, withIntermediateDirectories: false,
                                  attributes: [.posixPermissions: 0o700])
        sessionDirectory = session
        logFile = dataDirectory.appendingPathComponent("desktop.log")
        let logDescriptor = open(logFile.path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
        guard logDescriptor >= 0 else { throw CocoaError(.fileWriteNoPermission) }
        let log = FileHandle(fileDescriptor: logDescriptor, closeOnDealloc: true)
        let macOS = bundle.appendingPathComponent("Contents/MacOS")
        let resources = bundle.appendingPathComponent("Contents/Resources")
        let entry = resources.appendingPathComponent("server.bundle.cjs").path
        environment["BILI_RECORD_CONFIG_DIR"] = configRoot.path
        environment["BILI_RECORD_APP_ROOT"] = resources.path
        environment["BILI_RECORD_SERVER_ENTRY"] = entry
        environment["BILI_RECORD_DESKTOP_BUNDLE"] = bundle.path
        environment["BILI_RECORD_DESKTOP_SESSION_DIR"] = session.path
        let process = Process()
        process.executableURL = macOS.appendingPathComponent("node")
        process.arguments = [entry, "--prod", "--no-open"]
        process.environment = environment
        process.currentDirectoryURL = dataDirectory
        process.standardOutput = log
        process.standardError = log
        process.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.serviceStopped(process) }
        }
        child = process
        do {
            try process.run()
        } catch {
            child = nil
            throw error
        }
        readyTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] timer in
            guard let self, let ready = self.read(Ready.self, "ready.json") else { return }
            timer.invalidate()
            self.address = ready.url
            if ready.openBrowser || self.openRequested { self.openWebUI() }
        }
    }

    private func hasSettings(_ root: URL) -> Bool {
        files.fileExists(atPath: root.appendingPathComponent("BiliRecord2K/settings.json").path)
    }

    private func read<T: Decodable>(_ type: T.Type, _ filename: String) -> T? {
        guard let file = sessionDirectory?.appendingPathComponent(filename),
              let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func serviceStopped(_ process: Process) {
        child = nil
        readyTimer?.invalidate()
        let update = read(Update.self, "update.json").flatMap { update in
            let staging = update.stagingDirectory
            return staging.deletingLastPathComponent().path == bundle.deletingLastPathComponent().path &&
                staging.lastPathComponent.hasPrefix(".bilirecord2k-update-") ? update : nil
        }
        if let update, process.terminationReason == .exit, process.terminationStatus == 0 {
            installUpdate(update)
            return
        }
        if let update {
            writeUpdateStatus(update, "error", "旧版后台服务未能安全退出。")
            try? files.removeItem(at: update.stagingDirectory)
        }
        if quitRequested {
            NSApp.reply(toApplicationShouldTerminate: true)
        } else {
            if process.terminationStatus != 0 {
                showError("哔哩录播 2K 后台服务已停止", "查看日志以了解原因。\n\(logFile.path)")
            }
            NSApp.terminate(nil)
        }
    }

    private func installUpdate(_ update: Update) {
        let staging = update.stagingDirectory
        let candidate = staging.appendingPathComponent("BiliRecord2K.app")
        do {
            try swapBundles(candidate, bundle)
        } catch {
            writeUpdateStatus(update, "error", error.localizedDescription)
            try? files.removeItem(at: staging)
            relaunchAfterUpdate()
            return
        }
        writeUpdateStatus(update, "success", "")
        relaunchAfterUpdate { error in
            if let error {
                do {
                    try swapBundles(candidate, self.bundle)
                    try? files.removeItem(at: staging)
                    self.writeUpdateStatus(update, "error", error.localizedDescription)
                    self.relaunchAfterUpdate()
                } catch {
                    self.showError("更新后无法重新启动", "旧版本保存在 \(candidate.path)")
                    self.finishUpdate()
                }
            } else {
                try? files.removeItem(at: staging)
                self.finishUpdate()
            }
        }
    }

    private func relaunchAfterUpdate(completion: ((Error?) -> Void)? = nil) {
        releaseLock()
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = false
        config.environment = ProcessInfo.processInfo.environment
        NSWorkspace.shared.openApplication(at: bundle, configuration: config) { _, error in
            DispatchQueue.main.async {
                if let completion {
                    completion(error)
                } else {
                    if let error { self.showError("无法重新启动哔哩录播 2K", error.localizedDescription) }
                    self.finishUpdate()
                }
            }
        }
    }

    private func writeUpdateStatus(_ update: Update, _ state: String, _ message: String) {
        let value = ["version": update.version, "packagePath": update.packagePath, "status": state, "message": message]
        let destination = dataDirectory.appendingPathComponent("updates/last-update-status.json")
        do {
            try JSONSerialization.data(withJSONObject: value).write(to: destination, options: .atomic)
        } catch {
            NSLog("写入更新状态失败: %@", error.localizedDescription)
        }
    }

    private func finishUpdate() {
        if quitRequested {
            NSApp.reply(toApplicationShouldTerminate: true)
        } else {
            NSApp.terminate(nil)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openWebUI()
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let child else { return .terminateNow }
        quitRequested = true
        if child.isRunning { child.terminate() }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let sessionDirectory { try? files.removeItem(at: sessionDirectory) }
        releaseLock()
    }

    private func releaseLock() {
        if lockFile >= 0 {
            close(lockFile)
            lockFile = -1
        }
    }

    @objc private func openWebUI() {
        if let address { NSWorkspace.shared.open(address) } else { openRequested = true }
    }

    @objc private func openLog() {
        if let logFile { NSWorkspace.shared.open(logFile) }
    }

    private func showError(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}

if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--replace-bundle" {
    do {
        let installed = URL(fileURLWithPath: CommandLine.arguments[3]).resolvingSymlinksInPath()
        let running = NSWorkspace.shared.runningApplications.contains {
            $0.bundleURL?.resolvingSymlinksInPath() == installed
        }
        guard !running else {
            throw CocoaError(.fileLocking, userInfo: [NSLocalizedDescriptionKey: "请先从菜单栏退出已安装的应用。"])
        }
        try swapBundles(URL(fileURLWithPath: CommandLine.arguments[2]), installed)
        exit(0)
    } catch {
        FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
        exit(1)
    }
}

let application = NSApplication.shared
let launcher = Launcher()
application.delegate = launcher
application.setActivationPolicy(.accessory)
application.run()
