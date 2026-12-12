import AppKit
import ApplicationServices

func require(_ ok: Bool, _ reason: String) {
    if !ok {
        FileHandle.standardError.write(Data((reason + "\n").utf8))
        exit(1)
    }
}

func get<T>(_ node: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func text(_ node: AXUIElement, _ name: String) -> String {
    get(node, name) ?? ""
}

func descendants(_ node: AXUIElement) -> [AXUIElement] {
    let children: [AXUIElement] = get(node, "AXChildren") ?? []
    return [node] + children.flatMap(descendants)
}

func waitFor(_ reason: String, _ predicate: () -> Bool) {
    let end = Date().addingTimeInterval(8)
    while !predicate() {
        require(Date() < end, reason)
        Thread.sleep(forTimeInterval: 0.1)
    }
}

require(AXIsProcessTrusted(), "AX permission required")
let pid = pid_t(CommandLine.arguments[1])!
let app = AXUIElementCreateApplication(pid)
waitFor("bundle not running") {
    NSRunningApplication(processIdentifier: pid)?.isFinishedLaunching == true
}
let bundle = NSRunningApplication(processIdentifier: pid)
require(bundle?.bundleIdentifier == "org.areal.harness.nsh", "wrong bundle")
require(bundle?.executableURL?.resolvingSymlinksInPath().path == CommandLine.arguments[2], "wrong executable")
func nodes() -> [AXUIElement] {
    let windows: [AXUIElement] = get(app, "AXWindows") ?? []
    let matches = windows.filter { text($0, "AXTitle") == "AReaL Harness NSH" }
    return matches.count == 1 ? descendants(matches[0]) : []
}
let thread = "sidebar.thread/proj-stage0/thread-stage0"
let ids = ["sidebar.root", "sidebar.resize", "sidebar.project/proj-stage0", thread,
           "chat.list", "chat.turn/turn-0/item-0", "composer.input", "composer.send"]
func unique(_ tree: [AXUIElement], _ id: String) -> AXUIElement {
    let matches = tree.filter { text($0, "AXIdentifier") == id }
    require(matches.count == 1, "\(id) matches=\(matches.count)")
    return matches[0]
}

func check(_ stage: String) -> AXUIElement {
    let tree = nodes()
    print(stage, pid, tree.compactMap { node -> String? in
        let id = text(node, "AXIdentifier")
        let role = text(node, "AXRole")
        return id.isEmpty && role != "AXTextArea" ? nil : "\(role)/\(id)"
    })
    let roles = ["AXGroup", "AXButton", "AXGroup", "AXButton", "AXList", "AXGroup", "AXTextArea", "AXButton"]
    for (id, role) in zip(ids, roles) {
        require(text(unique(tree, id), "AXRole") == role, "wrong role for \(id)")
    }
    let editor = unique(tree, "composer.input")
    require(text(editor, "AXDescription") == "Message" || text(editor, "AXTitle") == "Message", "wrong label")
    return editor
}

waitFor("offline window missing") { nodes().contains { text($0, "AXIdentifier") == ids[5] } }
let editor = check("mount")
bundle?.activate(options: [])
require(AXUIElementSetAttributeValue(editor, "AXFocused" as CFString, kCFBooleanTrue) == .success, "focus failed")
waitFor("focus missing") { get(editor, "AXFocused") == true }
let focused = check("focus")
// 仅操作离线样本，验证原生编辑器仍持有文本选区。
func setText(_ value: String) {
    require(AXUIElementSetAttributeValue(focused, "AXValue" as CFString, value as CFString) == .success, "edit failed")
}
setText("a中文b")
var range = CFRange(location: 1, length: 2)
let selection = AXValueCreate(.cfRange, &range)!
require(AXUIElementSetAttributeValue(focused, "AXSelectedTextRange" as CFString, selection) == .success, "selection failed")
waitFor("selection missing") { text(focused, "AXSelectedText") == "中文" }
_ = check("selection")
setText("")
var previous = focused
for (suffix, stage) in [("-alt", "switch"), ("", "return")] {
    let button = unique(nodes(), thread + suffix)
    require(AXUIElementPerformAction(button, "AXPress" as CFString) == .success, "thread press failed")
    waitFor("thread did not change") {
        nodes().contains { text($0, "AXValue") == "Thread: thread-stage0" + suffix }
    }
    let current = check(stage)
    require(!CFEqual(previous, current), "editor was not rebuilt")
    previous = current
}
