export type AudioProcess = { pid: number; name: string };

export type MixReport = {
  enumerated: AudioProcess[];
  blocked: (AudioProcess & { reason: "blocklist" | "self-tree" })[];
  started: AudioProcess[];
  failed: (AudioProcess & { error: string })[];
};

export type MixState = { running: boolean; clients: AudioProcess[]; scans: number; lastError: string };

/** Same shape as win-app-audio; see index.js for what differs on macOS. */
declare const macAppAudio: {
  isSupported(): boolean;
  /** Owner of a window by CGWindowID; 0 if unknown. */
  pidFromWindowHandle(handle: string | number): number;
  /** Always null ("cannot tell"). */
  windowState(handle: string | number): {
    exists: boolean;
    visible: boolean;
    iconic: boolean;
  } | null;
  /** Capture only the application `pid` belongs to. `includeTree` is ignored. Throws on failure. */
  start(pid: number, includeTree: boolean, onChunk: (chunk: Buffer) => void): void;
  stop(): Promise<void>;
  lastError(): string;
  listAudioProcesses(): AudioProcess[];
  startSystemExcluding(excludedBundleIds: string[], onChunk: (chunk: Buffer) => void): MixReport;
  mixState(): MixState;
  sampleRate: number;
  channels: number;
};

export = macAppAudio;
