// Host-neutral Agent Profile management for CodeTour.
//
// The two readers of the product — the VS Code extension and the terminal
// reader — and the local web reader of ADR 0044 compose the same ACP stack:
// this package is its only copy. It knows Agent Profiles, the ACP process and
// session layers, the Agent Probe and the Step Chat responders, and nothing
// about a host: no `vscode`, no HTTP, no Tour model (see
// `test/noHostImports.test.ts`). The Tour Step Conversation store stays on
// the CodeTour side (ADR 0027) and consumes this package through the
// `StepChatResponder` contract.

export {
  findModelSelector,
  type AcpModelSelector,
  type AcpModelValue
} from "./acpModelOptions";

// The two neutral facts the package, the core and the hosts share: how to read
// a caught value's message, and what identifies a comparison.
export { messageOf } from "./messageOf";
export {
  canonicalComparisonPath,
  sameComparisonPath,
  type ComparisonIdentity
} from "./comparisonIdentity";

export {
  StepChatAgentUnavailableError,
  StepChatAnswerIncompleteError,
  type StepChatAgentIdentity,
  type StepChatAnswerEvents,
  type StepChatContext,
  type StepChatReference,
  type StepChatComparison,
  type StepChatHistoryEntry,
  type StepChatRequest,
  type StepChatResponder,
  type StepChatToolUse
} from "./stepChatContract";

export {
  ACP_AGENT_CHILD_ENV,
  spawnAcpAgent,
  type AcpAgentEntry,
  type AcpAgentProcess,
  type AcpAgentTransport
} from "./acpAgentProcess";

export {
  clientCapabilities,
  signInPlan,
  type AgentSignInPlan,
  type TerminalAuthSpec
} from "./agentAuth";

export {
  AGENT_PROBE_TIMEOUT_MS,
  authenticateAgentProfile,
  probeAgentProfile,
  type AgentProbeOptions
} from "./agentProbe";

export {
  AGENT_CATALOGUE,
  AgentSelection,
  agentCatalogueLabel,
  catalogueProfiles,
  commandExists,
  isSelectable,
  type AcpAgentProfile,
  type AgentAvailability,
  type AgentProbe,
  type AgentProbeOutcome,
  type AgentProfile,
  type AgentProfileView,
  type AgentSelectionOptions
} from "./agentCatalogue";

export {
  FORBIDDEN_TOOL_KINDS,
  openAskSession,
  type AcpToolKind,
  type AskSession,
  type AskSessionEvents,
  type ExecutedToolUse,
  type OpenAskSessionOptions,
  type PromptOutcome,
  type PromptStopReason,
  type TourStepContext,
  type TourStepExchange
} from "./acpSession";

export {
  CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
  excludeGraphicalMcpServers,
  isGraphicalCodeTourMcpServer
} from "./mcpServerGuard";

export {
  createAcpStepChatResponder,
  type AcpStepChatModelMemory,
  type AcpStepChatResponder,
  type AcpStepChatResponderHooks
} from "./stepChatAgent";

export {
  createFallbackStepChatResponder,
  type FallbackStepChatOptions
} from "./fallbackStepChatAgent";

export {
  createAgentController,
  type AgentConnectionResult,
  type AgentController,
  type AgentControllerOptions,
  type AgentControllerState,
  type AgentProfileState,
  type AgentSession,
  type AgentSessionEvents,
  type AgentSessionMessage,
  type AgentSessionModels,
  type AgentTerminalConnection
} from "./agentController";

export {
  PI_READONLY_LAUNCHER_VERSION,
  PI_READONLY_TOOLS,
  piAcpEntry,
  piReadonlyLauncher,
  piReadonlyLauncherScript,
  type PiReadonlyLauncherOptions
} from "./piReadonlyLauncher";

export { vibeAcpEntry } from "./vibeAcpEntry";
