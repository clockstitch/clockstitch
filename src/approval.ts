import type { Tool } from './model';

// How long a change request waits for the user. Every wait below has to outlast it,
// or a late approval would reach an assistant that has already given up.
export const approvalMs = 180_000;
// After approving a CSV transfer the user still chooses a file in a native dialog.
const filePickerMs = 135_000;
const waitMs = (op?: Tool['op']) => approvalMs + (op === 'import' || op === 'export' ? filePickerMs : 4000);
export const clientWaitMs = waitMs;
export const bridgeWaitMs = (op?: Tool['op']) => waitMs(op) + 1000;
// Many MCP clients give up after a minute without news.
export const progressMs = 10_000;
