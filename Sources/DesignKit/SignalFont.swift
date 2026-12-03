import SwiftUI
import CoreText

/// Figtree (Resources/Figtree-VariableFont_wght.ttf, SIL OFL 1.1).
/// Adapted from Churchfront Kit (Apache 2.0); see NOTICE.
public enum SignalFont {
    nonisolated(unsafe) public private(set) static var figtreeLoaded = false

    /// Registers Figtree for this process. Call once at launch.
    @discardableResult
    public static func register() -> Bool {
        if figtreeLoaded { return true }
        guard let url = figtreeURL() else { return false }
        var err: Unmanaged<CFError>?
        let ok = CTFontManagerRegisterFontsForURL(url as CFURL, .process, &err)
        figtreeLoaded = ok || CTFontCreateWithName("Figtree" as CFString, 12, nil).familyName == "Figtree"
        return figtreeLoaded
    }

    /// Finds the font without `Bundle.module` (build.sh assembles the .app by hand).
    /// Looks in the app's own resources, where build.sh copies it, then in the
    /// repository's Resources folder (for `swift run` and `swift test`).
    public static func figtreeURL() -> URL? {
        let name = "Figtree-VariableFont_wght", ext = "ttf"
        if let url = Bundle.main.url(forResource: name, withExtension: ext) { return url }
        // Sources/DesignKit/SignalFont.swift -> <repo>/Resources/
        let repoCopy = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/\(name).\(ext)")
        return FileManager.default.fileExists(atPath: repoCopy.path) ? repoCopy : nil
    }
}

private extension CTFont {
    var familyName: String { CTFontCopyFamilyName(self) as String }
}

public extension Font {
    /// Figtree when registered, the system font otherwise.
    static func signalSans(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        SignalFont.figtreeLoaded ? .custom("Figtree", size: size).weight(weight) : .system(size: size, weight: weight)
    }
}

public extension View {
    /// ALL CAPS panel label, tracked out.
    func signalPanelLabel(_ color: Color = SignalColor.inkSubtle) -> some View {
        font(.signalSans(11, .bold)).tracking(1.4).textCase(.uppercase).foregroundStyle(color).lineLimit(1).fixedSize()
    }
}

/// The small press-down feedback used on buttons.
public struct SignalPressStyle: ButtonStyle {
    public init() {}
    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.scaleEffect(configuration.isPressed ? 0.96 : 1).brightness(configuration.isPressed ? 0.08 : 0)
    }
}
