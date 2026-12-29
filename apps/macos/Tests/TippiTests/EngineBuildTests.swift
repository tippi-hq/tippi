import Testing

@testable import Tippi

@Suite struct EngineBuildTests {
    @Test func aLocalBuildKeepsItsDataApartFromTheInstalledApp() {
        #expect(EngineBuild.home(override: nil, shellBuild: 0).lastPathComponent == "tippi-dev")
        #expect(EngineBuild.home(override: nil, shellBuild: 23).lastPathComponent == "tippi")
    }

    @Test func tippiHomeWinsUnlessItIsEmpty() {
        #expect(EngineBuild.home(override: "/tmp/elsewhere", shellBuild: 23).path == "/tmp/elsewhere")
        #expect(EngineBuild.home(override: "", shellBuild: 23).lastPathComponent == "tippi")
    }
}
