// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TeaIosCore",
    platforms: [
        .macOS(.v13),
        .iOS(.v15),
    ],
    products: [
        .library(
            name: "TeaIosCore",
            targets: ["TeaIosCore"]
        ),
    ],
    targets: [
        .target(
            name: "TeaIosCore",
            dependencies: []
        ),
        .testTarget(
            name: "TeaIosCoreTests",
            dependencies: ["TeaIosCore"]
        ),
    ]
)
