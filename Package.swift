// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "CameraControl",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "CameraControl", targets: ["CameraControl"]),
        // The MCP server Claude uses to control Camera Control (ships inside Camera Control.app).
        .executable(name: "camera-control-mcp", targets: ["CameraControlMCP"]),
        // The ATEM and PTZ engine, usable on its own by other apps.
        .library(name: "ControlEngine", targets: ["ControlEngine"]),
    ],
    targets: [
        .target(name: "ControlEngine", path: "Sources/ControlEngine"),
        // Design tokens and the Figtree font loader (adapted from Churchfront Kit, Apache 2.0).
        .target(name: "DesignKit", path: "Sources/DesignKit"),
        // NDI in by loading the runtime at run time (no SDK needed to build).
        .target(name: "NDIBridge", path: "Sources/NDIBridge"),
        .executableTarget(name: "CameraControlMCP", path: "Sources/CameraControlMCP"),
        .executableTarget(
            name: "CameraControl",
            dependencies: ["ControlEngine", "NDIBridge", "DesignKit"],
            path: "Sources/CameraControl"
        ),
        // Runs the camera code against pretend cameras on this Mac: swift test
        .testTarget(name: "ControlEngineTests", dependencies: ["ControlEngine"], path: "Tests/ControlEngineTests"),
        .testTarget(name: "CameraControlTests", dependencies: ["CameraControl", "ControlEngine"], path: "Tests/CameraControlTests"),
    ]
    // The Mac's Command Line Tools (Dec 2026) can no longer link a 5.9 manifest, and their
    // PackageDescription library is missing the language-mode symbols too — so the manifest
    // stays plain 6.0 and the Swift 5 language mode is passed by build.sh and ci.sh instead.
)
