import Cocoa
import CoreGraphics
import Darwin
import Foundation
import WebKit

// MARK: - Focusable Borderless Window

final class FocusableWindow: NSWindow {
    override var canBecomeKey: Bool { return true }
    override var canBecomeMain: Bool { return true }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        // A docked surface follows its host even when dragged partly off-screen.
        styleMask.contains(.titled) ? super.constrainFrameRect(frameRect, to: screen) : frameRect
    }
}

// MARK: - Protocol Models

struct InsetsSpec: Codable {
    var left: Double?
    var right: Double?
    var top: Double?
    var bottom: Double?
    var panelWidth: Double?
    var width: Double? = nil
    var height: Double? = nil
}

struct HTMLPreviewSpec: Codable {
    var root: String?
    var path: String?
    var html: String?
}

struct ShowRequest: Codable {
    var key: String?
    var url: String?
    var title: String?
    var mode: String? // "docked" | "floating"
    var anchor: String? // "center_stage" | "right_panel" | "free"
    var insets: InsetsSpec?
    var isolated: Bool?
    var force_reload: Bool?
    var reopen: Bool?
    var open_request: Int?
    var html_preview: HTMLPreviewSpec?
}

struct HideRequest: Codable {
    var key: String?
    var discard: Bool?
}

struct BrowserLayoutRequest: Codable {
    var key: String
    var insets: InsetsSpec
}

struct ModeRequest: Codable {
    var mode: String?
}

struct BrowserTabCloseRequest {
    var key: String
    var open_request: Int
}

struct HostWindowInfo {
    let number: Int
    let cgBounds: CGRect
}

func logMsg(_ msg: String) {
    let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(msg)\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

// MARK: - Isolated Native Review Content World

let ideReviewWorld = WKContentWorld.world(name: "IdeReview")

// MARK: - Window & WebView Controller

final class IdeWebViewController: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSTextFieldDelegate, NSWindowDelegate {
    let window: FocusableWindow
    let toolbar: NSView
    let backBtn: NSButton
    let fwdBtn: NSButton
    let reloadBtn: NSButton
    let urlField: NSTextField
    let reviewBtn: NSButton
    let modeBtn: NSButton
    let closeBtn: NSButton
    let webContainer: NSView
    var navigationWidths: [NSLayoutConstraint] = []
    var modeWidth: NSLayoutConstraint?

    var webViews: [String: WKWebView] = [:]
    var isolatedWebViewKeys = Set<String>()
    // One explicitly selected local file per isolated HTML preview tab.
    // A navigated web page must never inherit permission to open another local file.
    var localHTMLFiles: [String: URL] = [:]
    var remoteHTMLKeys = Set<String>()
    var lastRequestedURL: [String: String] = [:]
    var observedURLs: [String: NSKeyValueObservation] = [:]
    var closedBrowserKeys = Set<String>()
    var tabOpenRequest: Int?
    var browserTabCloseRequest: BrowserTabCloseRequest?
    var currentKey: String = "default"
    var activeWebView: WKWebView?

    var mode: String = "docked" // "docked" | "floating"
    var anchor: String = "center_stage"
    var insets: InsetsSpec = InsetsSpec(left: 277, right: 8, top: 50, bottom: 36, panelWidth: 680)
    var reviewActive: Bool = false
    var userHidden: Bool = false
    var desiredVisible: Bool = false

    var reviewNavigating: [String: WKNavigation] = [:]
    let hostParentPID = ProcessInfo.processInfo.environment["HERDR_PARENT_PID"].flatMap(Int32.init)
    var focusAddressWhenShown = false
    var nativeEpoch = UUID().uuidString

    var trackTimer: Timer?
    var parentCheckCounter: Int = 0
    var lastAppliedFrame: CGRect = .zero
    var lastOrderedRelativeTo: Int = 0
    var activationObserver: NSObjectProtocol?
    var reviewShortcutMonitor: Any?

    let toolbarHeight: CGFloat = 36

    override init() {
        let initialFrame = NSRect(x: 320, y: 180, width: 760, height: 760)
        window = FocusableWindow(
            contentRect: initialFrame,
            styleMask: [.borderless, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isOpaque = true
        window.hasShadow = false
        window.backgroundColor = NSColor.windowBackgroundColor
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.isReleasedWhenClosed = false
        window.acceptsMouseMovedEvents = true

        toolbar = NSView(frame: .zero)
        toolbar.wantsLayer = true

        backBtn = NSButton(title: "←", target: nil, action: nil)
        fwdBtn = NSButton(title: "→", target: nil, action: nil)
        reloadBtn = NSButton(title: "↻", target: nil, action: nil)
        urlField = NSTextField(frame: .zero)
        reviewBtn = NSButton(title: "✦ 标注", target: nil, action: nil)
        modeBtn = NSButton(title: "独立窗", target: nil, action: nil)
        closeBtn = NSButton(title: "×", target: nil, action: nil)
        webContainer = NSView(frame: .zero)

        super.init()
        window.delegate = self
        setupMainMenu()
        setupUI()
    }

    private func loadNativeScripts() -> String? {
        guard let home = ProcessInfo.processInfo.environment["HERDR_APP_HOME"], !home.isEmpty else { return nil }
        let root = URL(fileURLWithPath: home).appendingPathComponent("mods/ide-review")
        let paths = ["native-transport.js", "annotator.js"]
        let parts = paths.compactMap { try? String(contentsOf: root.appendingPathComponent($0), encoding: .utf8) }
        return parts.count == paths.count ? parts.joined(separator: "\n") : nil
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 Herdr 内置浏览器", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let browserItem = NSMenuItem()
        mainMenu.addItem(browserItem)
        let browserMenu = NSMenu(title: "浏览器")
        browserMenu.addItem(withTitle: "输入网址", action: #selector(focusAddress), keyEquivalent: "l").target = self
        browserMenu.addItem(withTitle: "重新加载", action: #selector(reloadPage), keyEquivalent: "r").target = self
        browserMenu.addItem(withTitle: "关闭标签页", action: #selector(closeKeyWindow), keyEquivalent: "w").target = self
        browserItem.submenu = browserMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    private func styleButton(_ btn: NSButton, fontSize: CGFloat = 12, bold: Bool = false) {
        btn.bezelStyle = .rounded
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        btn.font = bold ? NSFont.systemFont(ofSize: fontSize, weight: .semibold) : NSFont.systemFont(ofSize: fontSize, weight: .medium)
        btn.contentTintColor = NSColor.labelColor
        btn.translatesAutoresizingMaskIntoConstraints = false
    }

    private func setupUI() {
        guard let content = window.contentView else { return }
        content.wantsLayer = true
        content.layer?.cornerRadius = 10
        content.layer?.masksToBounds = true
        content.layer?.borderWidth = 1
        content.layer?.borderColor = NSColor.separatorColor.cgColor

        toolbar.translatesAutoresizingMaskIntoConstraints = false
        toolbar.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor

        let divider = NSView(frame: .zero)
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor.separatorColor.cgColor
        divider.translatesAutoresizingMaskIntoConstraints = false

        webContainer.translatesAutoresizingMaskIntoConstraints = false

        styleButton(backBtn, fontSize: 13)
        styleButton(fwdBtn, fontSize: 13)
        styleButton(reloadBtn, fontSize: 13)
        styleButton(reviewBtn, fontSize: 11.5, bold: true)
        styleButton(modeBtn, fontSize: 11.5)
        styleButton(closeBtn, fontSize: 14)

        backBtn.target = self; backBtn.action = #selector(goBack)
        fwdBtn.target = self; fwdBtn.action = #selector(goForward)
        reloadBtn.target = self; reloadBtn.action = #selector(reloadPage)
        reviewBtn.target = self; reviewBtn.action = #selector(toggleReviewMode)
        modeBtn.target = self; modeBtn.action = #selector(toggleMode)
        closeBtn.target = self; closeBtn.action = #selector(closeKeyWindow)

        reviewBtn.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.12).cgColor
        reviewBtn.contentTintColor = NSColor.controlAccentColor
        modeBtn.layer?.backgroundColor = NSColor.quaternaryLabelColor.withAlphaComponent(0.15).cgColor

        urlField.translatesAutoresizingMaskIntoConstraints = false
        urlField.isBezeled = true
        urlField.bezelStyle = .roundedBezel
        urlField.font = NSFont.systemFont(ofSize: 12)
        urlField.placeholderString = "输入网址，按回车打开（如 localhost:3000）"
        reviewBtn.toolTip = "切换标注模式（⇧⌥A）· 点选元素或框选截图"
        modeBtn.toolTip = "在贴合和独立窗口之间切换"
        closeBtn.toolTip = "关闭当前浏览器标签页（⌘W）"
        urlField.delegate = self

        for v in [backBtn, fwdBtn, reloadBtn, urlField, reviewBtn, modeBtn, closeBtn] as [NSView] {
            toolbar.addSubview(v)
        }

        content.addSubview(toolbar)
        content.addSubview(divider)
        content.addSubview(webContainer)

        navigationWidths = [backBtn, fwdBtn, reloadBtn].map { $0.widthAnchor.constraint(equalToConstant: 24) }
        let modeWidth = modeBtn.widthAnchor.constraint(equalToConstant: 50)
        self.modeWidth = modeWidth
        NSLayoutConstraint.activate(navigationWidths + [modeWidth])
        NSLayoutConstraint.activate([
            toolbar.topAnchor.constraint(equalTo: content.topAnchor),
            toolbar.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            toolbar.heightAnchor.constraint(equalToConstant: toolbarHeight),

            divider.topAnchor.constraint(equalTo: toolbar.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            divider.heightAnchor.constraint(equalToConstant: 1),

            webContainer.topAnchor.constraint(equalTo: divider.bottomAnchor),
            webContainer.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webContainer.bottomAnchor.constraint(equalTo: content.bottomAnchor),

            backBtn.leadingAnchor.constraint(equalTo: toolbar.leadingAnchor, constant: 8),
            backBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            backBtn.heightAnchor.constraint(equalToConstant: 24),

            fwdBtn.leadingAnchor.constraint(equalTo: backBtn.trailingAnchor, constant: 2),
            fwdBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            fwdBtn.heightAnchor.constraint(equalToConstant: 24),

            reloadBtn.leadingAnchor.constraint(equalTo: fwdBtn.trailingAnchor, constant: 2),
            reloadBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            reloadBtn.heightAnchor.constraint(equalToConstant: 24),

            urlField.leadingAnchor.constraint(equalTo: reloadBtn.trailingAnchor, constant: 6),
            urlField.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            urlField.heightAnchor.constraint(equalToConstant: 24),

            reviewBtn.leadingAnchor.constraint(equalTo: urlField.trailingAnchor, constant: 6),
            reviewBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            reviewBtn.widthAnchor.constraint(equalToConstant: 58),
            reviewBtn.heightAnchor.constraint(equalToConstant: 24),

            modeBtn.leadingAnchor.constraint(equalTo: reviewBtn.trailingAnchor, constant: 4),
            modeBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            modeBtn.heightAnchor.constraint(equalToConstant: 24),

            closeBtn.leadingAnchor.constraint(equalTo: modeBtn.trailingAnchor, constant: 4),
            closeBtn.trailingAnchor.constraint(equalTo: toolbar.trailingAnchor, constant: -8),
            closeBtn.centerYAnchor.constraint(equalTo: toolbar.centerYAnchor),
            closeBtn.widthAnchor.constraint(equalToConstant: 24),
            closeBtn.heightAnchor.constraint(equalToConstant: 24),
        ])
    }

    private func fitToolbar(width: CGFloat) {
        let showNavigation = width >= 325
        let showMode = width >= 245
        if backBtn.isHidden == showNavigation {
            for (button, constraint) in zip([backBtn, fwdBtn, reloadBtn], navigationWidths) {
                button.isHidden = !showNavigation
                constraint.constant = showNavigation ? 24 : 0
            }
        }
        if modeBtn.isHidden == showMode {
            modeBtn.isHidden = !showMode
            modeWidth?.constant = showMode ? 50 : 0
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        logMsg("ide-webview started (parent=\(hostParentPID.map(String.init) ?? "none"))")
        // Common modes keep tracking responsive during mouse/resize drags.
        let timer = Timer(timeInterval: 1.0 / 30, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            self.parentCheckCounter += 1
            if self.parentCheckCounter >= 60 {
                self.parentCheckCounter = 0
                self.exitIfParentDead()
            }
            self.syncWindowPositionAndVisibility()
        }
        RunLoop.main.add(timer, forMode: .common)
        trackTimer = timer
        activationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncWindowPositionAndVisibility(forceOrder: true)
        }
        // Handle Shift+Option+A before WKWebView or URL field consumes it.
        // Local monitor never intercepts keys in Herdr's terminal or other apps.
        reviewShortcutMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self = self, event.window === self.window, self.window.isKeyWindow,
                  Self.isReviewShortcut(event) else { return event }
            if !event.isARepeat { self.toggleReviewMode() }
            return nil
        }
    }

    private static func isReviewShortcut(_ event: NSEvent) -> Bool {
        let relevant: NSEvent.ModifierFlags = [.shift, .option, .command, .control, .function]
        return event.modifierFlags.intersection(relevant) == [.shift, .option]
            && event.charactersIgnoringModifiers?.lowercased() == "a"
    }

    private func exitIfParentDead() {
        guard let pid = hostParentPID, pid > 1 else { return }
        if kill(pid, 0) != 0 && errno == ESRCH {
            logMsg("Host process \(pid) exited; terminating ide-webview")
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let monitor = reviewShortcutMonitor { NSEvent.removeMonitor(monitor) }
    }

    // MARK: - WebView Pool Management

    private func isBrowser(_ key: String) -> Bool { key.hasPrefix("browser:") }

    private func getOrCreateWebView(key: String, isolated: Bool = false) -> WKWebView {
        if let existing = webViews[key], isolatedWebViewKeys.contains(key) == isolated { return existing }
        if let existing = webViews.removeValue(forKey: key) {
            existing.removeFromSuperview()
            if activeWebView === existing { activeWebView = nil }
        }
        if isolated { isolatedWebViewKeys.insert(key) } else { isolatedWebViewKeys.remove(key) }

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = isolated ? .nonPersistent() : .default()
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let ucc = WKUserContentController()
        ucc.add(self, contentWorld: ideReviewWorld, name: "ideNativeReview")
        cfg.userContentController = ucc

        let wv = WKWebView(frame: webContainer.bounds, configuration: cfg)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = true
        wv.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
        webViews[key] = wv

        observedURLs[key] = wv.observe(\.url, options: [.new]) { [weak self, weak wv] _, _ in
            DispatchQueue.main.async {
                guard let self = self, let wv = wv, self.webViews[key] === wv,
                      self.reviewNavigating[key] == nil else { return }
                self.updateReviewPage(wv, key: key)
            }
        }
        return wv
    }

    private func mountWebView(key: String, isolated: Bool = false) -> WKWebView {
        let wv = getOrCreateWebView(key: key, isolated: isolated)
        if activeWebView !== wv {
            activeWebView?.removeFromSuperview()
            wv.frame = webContainer.bounds
            webContainer.addSubview(wv)
            activeWebView = wv
            currentKey = key
        }
        return wv
    }

    // MARK: - Control API Handlers (Main Thread)

    private func localHTMLFile(_ spec: HTMLPreviewSpec) -> URL? {
        guard let rootPath = spec.root, rootPath.hasPrefix("/"),
              let path = spec.path, path.hasPrefix("/"),
              ["html", "htm"].contains(URL(fileURLWithPath: path).pathExtension.lowercased()) else { return nil }
        let root = URL(fileURLWithPath: rootPath, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        let file = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
        let components = root.pathComponents
        guard file.pathComponents.count > components.count, file.pathComponents.starts(with: components),
              ["html", "htm"].contains(file.pathExtension.lowercased()),
              (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
              FileManager.default.isReadableFile(atPath: file.path) else { return nil }
        return file
    }

    @discardableResult
    func handleShow(_ req: ShowRequest) -> String? {
        let key = (req.key?.isEmpty == false ? req.key! : "browser:default")
        let htmlPreview = req.html_preview
        var localFile: URL?
        if let spec = htmlPreview {
            guard isBrowser(key), (req.url ?? "").isEmpty else { return "HTML 只能在浏览器标签中预览" }
            if spec.html == nil {
                guard let file = localHTMLFile(spec) else { return "无法打开此 HTML：文件不可读或不在工作区内" }
                localFile = file
            }
        }
        if closedBrowserKeys.contains(key) {
            guard req.reopen == true else { return nil }
            closedBrowserKeys.remove(key)
        }
        let switchingView = key != currentKey
        if switchingView {
            endReview()
            focusAddressWhenShown = false
            window.makeFirstResponder(nil)
        }
        if let m = req.mode, m == "docked" || m == "floating" { applyMode(m) }
        let isolated = htmlPreview != nil || req.isolated == true
        let existing = webViews[key] != nil && isolatedWebViewKeys.contains(key) == isolated
        if !existing || htmlPreview != nil { endReview() }
        if let a = req.anchor, !a.isEmpty { anchor = a }
        if let ins = req.insets { insets = ins }
        if let title = req.title, !title.isEmpty { window.title = title }

        let wv = mountWebView(key: key, isolated: isolated)
        tabOpenRequest = req.open_request
        if browserTabCloseRequest?.key == key { browserTabCloseRequest = nil }
        localHTMLFiles[key] = localFile
        if htmlPreview?.html != nil { remoteHTMLKeys.insert(key) } else { remoteHTMLKeys.remove(key) }

        let rawURL = req.url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !existing, htmlPreview == nil, rawURL.isEmpty { focusAddressWhenShown = true }

        if let spec = htmlPreview {
            if !existing || req.force_reload == true {
                if let file = localFile {
                    // Grant read access only to the page's own directory.
                    wv.loadFileURL(file, allowingReadAccessTo: file.deletingLastPathComponent())
                } else if let html = spec.html {
                    wv.loadHTMLString(html, baseURL: nil)
                }
            }
            urlField.stringValue = localFile?.lastPathComponent ?? (spec.path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "HTML 预览")
        } else if !rawURL.isEmpty {
            let normalized = pageURL(rawURL)
            let shouldLoad = !existing || req.force_reload == true
            if shouldLoad, let u = URL(string: normalized) {
                lastRequestedURL[key] = normalized
                logMsg("load[\(key)]: \(normalized)")
                wv.load(URLRequest(url: u))
                urlField.stringValue = normalized
            } else {
                urlField.stringValue = wv.url?.absoluteString ?? normalized
            }
        } else if !existing || urlField.currentEditor() == nil {
            urlField.stringValue = wv.url?.absoluteString ?? ""
        }

        updateReviewPage(wv, key: key, install: false)
        userHidden = false
        desiredVisible = true
        if mode == "floating" {
            positionFloatingWindowIfNeeded()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else {
            syncWindowPositionAndVisibility(forceOrder: true)
        }
        return nil
    }

    func handleHide(_ req: HideRequest?) {
        if let key = req?.key, !key.isEmpty {
            if req?.discard == true {
                if browserTabCloseRequest?.key == key { browserTabCloseRequest = nil }
                closedBrowserKeys.remove(key)
                discardBrowserPage(key)
            }
            if key != currentKey { return }
        }
        endReview()
        focusAddressWhenShown = false
        desiredVisible = false
        window.orderOut(nil)
    }

    private func discardBrowserPage(_ key: String) {
        if let wv = webViews.removeValue(forKey: key) {
            wv.stopLoading()
            wv.removeFromSuperview()
            if activeWebView === wv { activeWebView = nil }
        }
        isolatedWebViewKeys.remove(key)
        localHTMLFiles.removeValue(forKey: key)
        remoteHTMLKeys.remove(key)
        observedURLs.removeValue(forKey: key)
        lastRequestedURL.removeValue(forKey: key)
        reviewNavigating.removeValue(forKey: key)
    }

    func handleBrowserLayout(_ req: BrowserLayoutRequest) {
        guard currentKey == req.key, anchor == "center_stage" else { return }
        insets = req.insets
        syncWindowPositionAndVisibility()
    }

    func applyMode(_ nextMode: String) {
        if mode == nextMode { return }
        mode = nextMode
        if mode == "floating" {
            fitToolbar(width: 540)
            window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
            window.hasShadow = true
            window.titleVisibility = .visible
            window.titlebarAppearsTransparent = false
            window.level = .normal
            modeBtn.title = "贴合"
            positionFloatingWindowIfNeeded()
            if desiredVisible {
                window.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
            }
        } else {
            window.styleMask = [.borderless, .resizable]
            window.level = .normal
            window.hasShadow = anchor != "center_stage"
            modeBtn.title = "独立窗"
            lastAppliedFrame = .zero
            if desiredVisible {
                syncWindowPositionAndVisibility(forceOrder: true)
            }
        }
    }

    private func positionFloatingWindowIfNeeded() {
        if let host = findHostWindow(), let primaryH = primaryScreenHeight() {
            let w: CGFloat = max(560, min(860, host.cgBounds.width * 0.5))
            let h: CGFloat = max(620, host.cgBounds.height - 20)
            let x = host.cgBounds.maxX + 8
            let appKitY = primaryH - (host.cgBounds.origin.y + h)
            var frame = NSRect(x: x, y: appKitY, width: w, height: h)
            if let scr = NSScreen.main {
                if frame.maxX > scr.visibleFrame.maxX {
                    frame.origin.x = max(scr.visibleFrame.minX + 40, scr.visibleFrame.maxX - w - 16)
                }
                if frame.minY < scr.visibleFrame.minY {
                    frame.origin.y = scr.visibleFrame.minY + 10
                }
            }
            window.setFrame(frame, display: true)
        }
    }

    // MARK: - CoreGraphics Host Window Tracking

    private func primaryScreenHeight() -> CGFloat? {
        guard let first = NSScreen.screens.first else { return nil }
        return first.frame.height
    }

    private func findHostWindow() -> HostWindowInfo? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              let parent = hostParentPID else {
            return nil
        }
        var best: HostWindowInfo?
        for entry in list {
            let ownerPID = entry[kCGWindowOwnerPID as String] as? pid_t ?? 0
            guard ownerPID == parent else { continue }
            let layer = entry[kCGWindowLayer as String] as? Int ?? -1
            if layer != 0 { continue }
            guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { continue }
            if rect.width < 300 || rect.height < 200 { continue }
            let num = entry[kCGWindowNumber as String] as? Int ?? 0
            if best == nil || (rect.width * rect.height) > (best!.cgBounds.width * best!.cgBounds.height) {
                best = HostWindowInfo(number: num, cgBounds: rect)
            }
        }
        return best
    }

    private func syncWindowPositionAndVisibility(forceOrder: Bool = false) {
        if !desiredVisible || userHidden {
            if window.isVisible { window.orderOut(nil) }
            return
        }
        if mode == "floating" { return }

        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let myPID = ProcessInfo.processInfo.processIdentifier
        guard frontPID == hostParentPID || frontPID == myPID else {
            if window.isVisible { window.orderOut(nil) }
            return
        }
        guard let host = findHostWindow(), let primaryH = primaryScreenHeight() else {
            if window.isVisible { window.orderOut(nil) }
            return
        }

        let coversTab = anchor == "center_stage"
        let level: NSWindow.Level = coversTab ? .floating : .normal
        if window.level != level { window.level = level }
        if coversTab && window.hasShadow { window.hasShadow = false }
        if !coversTab && !window.hasShadow { window.hasShadow = true }

        let cw = host.cgBounds.width
        let ch = host.cgBounds.height
        let topInset = CGFloat(insets.top ?? 50)
        let bottomInset = CGFloat(insets.bottom ?? 36)
        let lInset = CGFloat(insets.left ?? 277)
        let rInset = CGFloat(insets.right ?? 8)
        let targetX = host.cgBounds.origin.x + lInset
        let targetW = cw - lInset - rInset
        let targetY_CG = host.cgBounds.origin.y + topInset
        let targetH = ch - topInset - bottomInset

        guard targetW >= 155, targetH >= toolbarHeight + 1 else {
            if window.isVisible { window.orderOut(nil) }
            return
        }
        fitToolbar(width: targetW)
        let targetY_AppKit = primaryH - (targetY_CG + targetH)
        let nextFrame = NSRect(x: round(targetX), y: round(targetY_AppKit), width: round(targetW), height: round(targetH))

        if !window.isVisible || forceOrder || lastOrderedRelativeTo != host.number {
            window.setFrame(nextFrame, display: true)
            if coversTab { window.orderFrontRegardless() }
            else { window.order(.above, relativeTo: host.number) }
            lastAppliedFrame = nextFrame
            lastOrderedRelativeTo = host.number
        } else if abs(nextFrame.origin.x - lastAppliedFrame.origin.x) > 0.5 ||
                  abs(nextFrame.origin.y - lastAppliedFrame.origin.y) > 0.5 ||
                  abs(nextFrame.width - lastAppliedFrame.width) > 0.5 ||
                  abs(nextFrame.height - lastAppliedFrame.height) > 0.5 {
            window.setFrame(nextFrame, display: true)
            lastAppliedFrame = nextFrame
        }
        if focusAddressWhenShown, window.isVisible {
            focusAddressWhenShown = false
            NSApp.activate(ignoringOtherApps: true)
            focusAddress()
        }
    }

    // MARK: - Toolbar Actions

    @objc func focusAddress() {
        guard window.isVisible else { return }
        window.makeKey()
        window.makeFirstResponder(urlField)
        urlField.selectText(nil)
    }

    @objc func goBack() { activeWebView?.goBack() }
    @objc func goForward() { activeWebView?.goForward() }
    @objc func reloadPage() { activeWebView?.reload() }

    private func isLocalHTMLReviewPage(_ url: URL, key: String) -> Bool {
        guard isBrowser(key), url.isFileURL, let selected = localHTMLFiles[key] else { return false }
        return URL(fileURLWithPath: url.path).standardizedFileURL == selected
    }

    @objc func toggleReviewMode() {
        if reviewActive { endReview(); return }
        guard let wv = activeWebView, reviewNavigating[currentKey] == nil, let url = wv.url,
              ["http", "https"].contains(url.scheme ?? "") || isLocalHTMLReviewPage(url, key: currentKey) else {
            let alert = NSAlert()
            alert.messageText = "请先打开网页或本地 HTML 文件，再开启标注"
            alert.runModal()
            return
        }
        guard loadNativeScripts() != nil else {
            let alert = NSAlert()
            alert.messageText = "缺少 UI Review 标注脚本资源"
            alert.runModal()
            return
        }
        reviewActive = true
        updateReviewButtonStyle()
        updateReviewPage(wv, key: currentKey, install: true)
    }

    private func endReview() {
        guard reviewActive else { return }
        reviewActive = false
        nativeEpoch = UUID().uuidString
        if let wv = activeWebView {
            evaluateReviewJS(wv, "window.__ideSetNativeAnnotator?.(false, '');")
        }
        updateReviewButtonStyle()
    }

    private func updateReviewButtonStyle() {
        if reviewActive {
            reviewBtn.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
            reviewBtn.contentTintColor = NSColor.white
            reviewBtn.title = "✦ 标注中"
        } else {
            reviewBtn.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.12).cgColor
            reviewBtn.contentTintColor = NSColor.controlAccentColor
            reviewBtn.title = "✦ 标注"
        }
    }

    @objc func toggleMode() {
        applyMode(mode == "docked" ? "floating" : "docked")
    }

    @objc func closeKeyWindow() {
        if let keyWindow = NSApp.keyWindow, keyWindow !== window {
            keyWindow.performClose(nil)
            return
        }
        if mode == "docked", activeWebView != nil, let open = tabOpenRequest {
            browserTabCloseRequest = BrowserTabCloseRequest(key: currentKey, open_request: open)
        }
        hideByUser()
    }

    @objc func hideByUser() {
        endReview()
        focusAddressWhenShown = false
        userHidden = true
        desiredVisible = false
        window.orderOut(nil)
        closedBrowserKeys.insert(currentKey)
        discardBrowserPage(currentKey)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender === window {
            closeKeyWindow()
            return false
        }
        return true
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let raw = urlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if raw.isEmpty { return true }
            if let u = URL(string: pageURL(raw)), let host = u.host, !host.isEmpty,
               ["http", "https"].contains(u.scheme?.lowercased() ?? "") {
                // Navigating to a web URL clears local file preview binding.
                localHTMLFiles.removeValue(forKey: currentKey)
                remoteHTMLKeys.remove(currentKey)
                lastRequestedURL[currentKey] = u.absoluteString
                activeWebView?.load(URLRequest(url: u))
                window.makeFirstResponder(activeWebView)
            } else {
                NSSound.beep()
            }
            return true
        }
        return false
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() {
            let key = webViews.first(where: { $0.value === webView })?.key
            if scheme == "file" {
                let allowed = key.flatMap { localHTMLFiles[$0] }
                let sourceURL = navigationAction.sourceFrame.request.url
                let sourceIsLocal = sourceURL == nil || sourceURL?.scheme == "about" || sourceURL?.isFileURL == true
                let destination = URL(fileURLWithPath: url.path).standardizedFileURL
                decisionHandler(navigationAction.targetFrame?.isMainFrame == true && sourceIsLocal && allowed == destination ? .allow : .cancel)
                return
            }
            if let key = key, isolatedWebViewKeys.contains(key), !["http", "https", "about", "data", "blob"].contains(scheme) {
                decisionHandler(.cancel)
                return
            }
            if !["http", "https", "about", "data", "blob"].contains(scheme) {
                logMsg("opening external scheme in OS: \(url.absoluteString)")
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let key = webViews.first(where: { $0.value === webView })?.key, let navigation = navigation else { return }
        reviewNavigating[key] = navigation
        if webView === activeWebView { nativeEpoch = UUID().uuidString }
        evaluateReviewJS(webView, "window.__ideSetNativeAnnotator?.(false, '');")
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if webView === activeWebView, let u = webView.url {
            if urlField.currentEditor() == nil {
                urlField.stringValue = u.isFileURL ? u.lastPathComponent : u.absoluteString
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finishReviewNavigation(webView, navigation: navigation)
        if webView === activeWebView, let u = webView.url {
            if urlField.currentEditor() == nil {
                urlField.stringValue = u.isFileURL ? u.lastPathComponent : u.absoluteString
            }
        }
    }

    private func finishReviewNavigation(_ wv: WKWebView, navigation: WKNavigation?) {
        guard let key = webViews.first(where: { $0.value === wv })?.key,
              let started = reviewNavigating[key], started === navigation else { return }
        reviewNavigating.removeValue(forKey: key)
        updateReviewPage(wv, key: key, install: true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finishReviewNavigation(webView, navigation: navigation)
        logMsg("didFail: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finishReviewNavigation(webView, navigation: navigation)
        logMsg("didFailProvisional: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // Keep a single browser surface even for target=_blank links.
        if let url = navigationAction.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            webView.load(navigationAction.request)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "页面提示"
        alert.informativeText = String(message.prefix(16000))
        alert.addButton(withTitle: "关闭")
        alert.runModal()
        completionHandler()
    }

    // MARK: - Isolated Native Review Bridge

    private func jsValue(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
              let text = String(data: data, encoding: .utf8) else { return "null" }
        return text
    }

    private func evaluateReviewJS(_ wv: WKWebView, _ script: String, completionHandler: ((Any?, Error?) -> Void)? = nil) {
        wv.evaluateJavaScript(script, in: nil, in: ideReviewWorld) { result in
            switch result {
            case .success(let value): completionHandler?(value, nil)
            case .failure(let error): completionHandler?(nil, error)
            }
        }
    }

    private func updateReviewPage(_ wv: WKWebView, key: String, install: Bool = false) {
        guard reviewNavigating[key] == nil else { return }
        if let u = wv.url, wv === activeWebView, urlField.currentEditor() == nil {
            urlField.stringValue = u.isFileURL ? u.lastPathComponent : u.absoluteString
        }
        guard reviewActive, wv === activeWebView, install else { return }
        let isHTTP = ["http", "https"].contains(wv.url?.scheme ?? "")
        let isLocalHTML = wv.url.map { isLocalHTMLReviewPage($0, key: key) } ?? false
        guard isHTTP || isLocalHTML, let script = loadNativeScripts() else { return }
        nativeEpoch = UUID().uuidString
        evaluateReviewJS(wv, script + "\nwindow.__ideSetNativeAnnotator?.(true, \(jsValue(nativeEpoch)));")
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "ideNativeReview",
              message.world === ideReviewWorld,
              message.frameInfo.isMainFrame,
              let dict = message.body as? [String: Any],
              let wv = message.webView else { return }
        nativeReviewRequest(message, dict: dict, wv: wv)
    }

    private func nativeReviewRequest(_ message: WKScriptMessage, dict: [String: Any], wv: WKWebView) {
        let key = currentKey
        guard activeWebView === wv, reviewActive, reviewNavigating[key] == nil,
              let epoch = dict["activationNonce"] as? String, epoch == nativeEpoch,
              let url = wv.url, dict["url"] as? String == url.absoluteString else { return }
        if isLocalHTMLReviewPage(url, key: key) {
            guard let frameURL = message.frameInfo.request.url, isLocalHTMLReviewPage(frameURL, key: key) else { return }
        } else {
            guard ["http", "https"].contains(url.scheme ?? ""),
                  message.frameInfo.securityOrigin.host == url.host,
                  message.frameInfo.securityOrigin.protocol == url.scheme else { return }
        }

        let current = { [weak self, weak wv] in
            guard let self = self, let wv = wv else { return false }
            return self.reviewActive && self.activeWebView === wv && self.currentKey == key && self.nativeEpoch == epoch && wv.url == url
        }

        let type = dict["type"] as? String ?? ""
        if type == "exit" { endReview(); return }
        if type == "copy", let text = dict["text"] as? String, text.utf8.count <= 100_000 {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            return
        }
        guard let id = dict["id"] as? Int else { return }
        let reply: ([String: Any]) -> Void = { [weak self, weak wv] body in
            guard let self = self, let wv = wv, current() else { return }
            self.evaluateReviewJS(wv, "window.__ideNativeReviewReply?.(\(id), \(self.jsValue(body)));")
        }

        let port = ProcessInfo.processInfo.environment["HERDR_ANNOTATE_PORT"].flatMap(UInt16.init) ?? 17501
        guard let token = ProcessInfo.processInfo.environment["HERDR_WEBVIEW_TOKEN"], !token.isEmpty else {
            reply(["ok": false, "error": "UI Review 凭据缺失"])
            return
        }

        let request: (String, [String: Any]?) -> Void = { route, body in
            guard current(), var parts = URLComponents(string: "http://127.0.0.1:\(port)/native/\(route)") else { return }
            if route == "status" { parts.queryItems = [URLQueryItem(name: "url", value: url.absoluteString)] }
            guard let target = parts.url else { return }
            var req = URLRequest(url: target, timeoutInterval: 5)
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let body = body {
                req.httpMethod = "POST"
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = try? JSONSerialization.data(withJSONObject: body)
            }
            URLSession.shared.dataTask(with: req) { data, response, _ in
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] ?? [:]
                let ok = (response as? HTTPURLResponse)?.statusCode == 200
                DispatchQueue.main.async {
                    reply(ok ? ["ok": true, "data": json] : ["ok": false, "error": json["error"] as? String ?? "UI Review 未连接，草稿保留"])
                }
            }.resume()
        }

        if type == "status" { request("status", nil); return }
        guard type == "stage", var payload = dict["payload"] as? [String: Any],
              ["stage", "silent_stage"].contains(payload["action"] as? String ?? ""),
              payload["url"] as? String == url.absoluteString,
              let bytes = try? JSONSerialization.data(withJSONObject: payload), bytes.count <= 100_000 else {
            reply(["ok": false, "error": "标注内容无效或超过本地大小限制"])
            return
        }
        payload.removeValue(forKey: "screenshotDataUrl")
        payload["requestId"] = UUID().uuidString

        if dict["captureScreenshot"] as? Bool != true {
            request("annotations", payload)
            return
        }
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = true
        wv.takeSnapshot(with: config) { image, _ in
            guard current() else { return }
            guard let data = image?.tiffRepresentation.flatMap({ NSBitmapImageRep(data: $0)?.representation(using: .png, properties: [:]) }),
                  data.count <= 8 * 1024 * 1024 else {
                reply(["ok": false, "error": "截图失败或超过 8 MiB，标注仍可自动同步"])
                return
            }
            payload["screenshotDataUrl"] = "data:image/png;base64," + data.base64EncodedString()
            request("annotations", payload)
        }
    }

    // MARK: - Helpers

    private func pageURL(_ raw: String) -> String {
        if raw.isEmpty { return "" }
        let normalized = normalizeURL(raw)
        if var parts = URLComponents(string: normalized), parts.host != nil, parts.path.isEmpty {
            parts.path = "/"
            return parts.string ?? normalized
        }
        return normalized
    }

    private func normalizeURL(_ raw: String) -> String {
        if ["http", "https"].contains(URLComponents(string: raw)?.scheme?.lowercased() ?? "") {
            return raw
        }
        if raw.hasPrefix("localhost") || raw.hasPrefix("127.0.0.1") || raw.hasPrefix("[::1]") {
            return "http://" + raw
        }
        return "https://" + raw
    }

    func healthDict() -> [String: Any] {
        return [
            "ok": true,
            "service": "ide-webview",
            "app_home": ProcessInfo.processInfo.environment["HERDR_APP_HOME"] ?? "",
            "visible": desiredVisible && !userHidden && window.isVisible,
            "desired_visible": desiredVisible && !userHidden,
            "key": currentKey,
            "url": activeWebView?.url?.absoluteString ?? "",
            "title": activeWebView?.title ?? "",
            "loading": activeWebView?.isLoading ?? false,
            "mode": mode,
            "anchor": anchor,
            "review_active": reviewActive,
            "parent_pid": hostParentPID ?? 0,
            "browser_tab_close": browserTabCloseRequest.map { request -> [String: Any] in
                ["key": request.key, "open_request": request.open_request]
            } as Any? ?? NSNull(),
            "capabilities": ["isolated_preview": true]
        ]
    }
}

// MARK: - Minimal POSIX Localhost HTTP Control Server (127.0.0.1 only)

final class LocalHTTPServer {
    let port: UInt16
    let controller: IdeWebViewController
    var listenFD: Int32 = -1

    init(port: UInt16, controller: IdeWebViewController) {
        self.port = port
        self.controller = controller
    }

    func start() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.runLoop()
        }
    }

    private func runLoop() {
        listenFD = socket(AF_INET, SOCK_STREAM, 0)
        guard listenFD >= 0 else { exit(1) }

        var yes: Int32 = 1
        setsockopt(listenFD, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindRes != 0 {
            close(listenFD)
            fputs("WebView port unavailable; refusing another instance\n", stderr)
            exit(1)
        }
        listen(listenFD, 16)

        while true {
            var clientAddr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    accept(listenFD, $0, &len)
                }
            }
            if clientFD < 0 { continue }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.handleClient(fd: clientFD)
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        var expectedTotal: Int? = nil

        while true {
            let n = recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { break }
            buffer.append(contentsOf: chunk[0..<n])
            if expectedTotal == nil, let range = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let headerStr = String(data: buffer.subdata(in: 0..<range.lowerBound), encoding: .utf8) ?? ""
                var contentLen = 0
                for line in headerStr.split(separator: "\r\n") {
                    if line.lowercased().hasPrefix("content-length:") {
                        contentLen = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
                    }
                }
                expectedTotal = range.upperBound + contentLen
            }
            if let exp = expectedTotal, buffer.count >= exp { break }
            if buffer.count > 1_000_000 { break }
        }

        guard let range = buffer.range(of: Data("\r\n\r\n".utf8)) else { return }
        let headerStr = String(data: buffer.subdata(in: 0..<range.lowerBound), encoding: .utf8) ?? ""
        let bodyData = buffer.subdata(in: range.upperBound..<buffer.count)
        let firstLine = headerStr.split(separator: "\r\n").first ?? ""
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else { return }
        let method = String(parts[0])
        let path = String(parts[1]).split(separator: "?").first.map(String.init) ?? "/"

        let token = ProcessInfo.processInfo.environment["HERDR_WEBVIEW_TOKEN"] ?? ""
        let auth = headerStr.components(separatedBy: "\r\n")
            .first { $0.lowercased().hasPrefix("authorization:") }?
            .dropFirst("authorization:".count)
            .trimmingCharacters(in: .whitespaces) ?? ""
        guard !token.isEmpty, auth == "Bearer \(token)" else {
            sendJSON(fd: fd, status: "401 Unauthorized", obj: ["ok": false])
            return
        }

        var respObj: [String: Any] = ["ok": true]
        var status = "200 OK"

        if method == "GET" && path == "/health" {
            DispatchQueue.main.sync {
                respObj = self.controller.healthDict()
            }
        } else if method == "POST" && path == "/show" {
            if let req = try? JSONDecoder().decode(ShowRequest.self, from: bodyData) {
                DispatchQueue.main.sync {
                    if let error = self.controller.handleShow(req) {
                        status = "400 Bad Request"
                        respObj = ["ok": false, "error": error]
                    } else {
                        respObj = self.controller.healthDict()
                    }
                }
            } else {
                status = "400 Bad Request"
                respObj = ["ok": false, "error": "invalid json"]
            }
        } else if method == "POST" && path == "/hide" {
            let req = try? JSONDecoder().decode(HideRequest.self, from: bodyData)
            DispatchQueue.main.sync {
                self.controller.handleHide(req)
                respObj = ["ok": true]
            }
        } else if method == "POST" && path == "/browser-layout",
                  let req = try? JSONDecoder().decode(BrowserLayoutRequest.self, from: bodyData) {
            DispatchQueue.main.sync {
                self.controller.handleBrowserLayout(req)
            }
        } else if method == "POST" && path == "/set-mode" {
            if let req = try? JSONDecoder().decode(ModeRequest.self, from: bodyData), let m = req.mode {
                DispatchQueue.main.sync {
                    self.controller.applyMode(m)
                    respObj = self.controller.healthDict()
                }
            }
        } else if method == "POST" && path == "/quit" {
            sendJSON(fd: fd, status: "200 OK", obj: ["ok": true])
            DispatchQueue.main.async { NSApp.terminate(nil) }
            return
        } else {
            status = "404 Not Found"
            respObj = ["ok": false, "error": "not found"]
        }

        sendJSON(fd: fd, status: status, obj: respObj)
    }

    private func sendJSON(fd: Int32, status: String, obj: [String: Any]) {
        let jsonData = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
        let header = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(jsonData.count)\r\nConnection: close\r\n\r\n"
        var out = Data(header.utf8)
        out.append(jsonData)
        out.withUnsafeBytes { rawBuf in
            guard let ptr = rawBuf.baseAddress else { return }
            _ = send(fd, ptr, out.count, 0)
        }
    }
}

// MARK: - Entrypoint

var port: UInt16 = 17515
let args = CommandLine.arguments
if let idx = args.firstIndex(of: "--port"), idx + 1 < args.count, let p = UInt16(args[idx + 1]) {
    port = p
}

let app = NSApplication.shared
let controller = IdeWebViewController()
app.delegate = controller
let server = LocalHTTPServer(port: port, controller: controller)
server.start()
app.run()
