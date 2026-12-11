const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockStartBackgroundInit = jest.fn();
const mockEnsureReady = jest.fn().mockResolvedValue(undefined);

jest.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: jest.fn().mockImplementation(() => ({
    setRequestHandler: jest.fn(),
    connect: mockConnect,
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock("../../src/mcp/tools", () => ({
  TTSTools: jest.fn().mockImplementation(() => ({
    ensureReady: mockEnsureReady,
    startBackgroundInitialization: mockStartBackgroundInit,
    synthesizeText: jest.fn(),
    getStatus: jest.fn(),
    shutdown: jest.fn().mockResolvedValue(undefined),
  })),
  ALL_TOOLS: [],
  executeToolAndHandleErrors: jest.fn(),
}));

describe("MCP Server Entry", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("advertises the real package.json version instead of 0.0.0-dev", () => {
    const pkg = require("../../package.json");
    const { getServerVersion } = require("../../src/mcp/mcp-server");
    expect(getServerVersion()).toBe(pkg.version);
    expect(getServerVersion()).not.toBe("0.0.0-dev");
  });

  it("connects stdio transport BEFORE background initialization so cold setup never blocks handshake", async () => {
    const callOrder: string[] = [];
    mockConnect.mockImplementationOnce(async () => {
      callOrder.push("connect");
    });
    mockStartBackgroundInit.mockImplementationOnce(() => {
      callOrder.push("bgInit");
    });

    const { createMCPServer } = require("../../src/mcp/mcp-server");
    await expect(createMCPServer()).resolves.toBeUndefined();

    expect(callOrder).toEqual(["connect", "bgInit"]);
    expect(mockEnsureReady).not.toHaveBeenCalled();
  });
});
