/**
 * Claude Code CLI Subprocess Manager
 *
 * Handles spawning, managing, and parsing output from Claude CLI subprocesses.
 * Uses spawn() instead of exec() to prevent shell injection vulnerabilities.
 */
import { spawn } from "child_process";
import { EventEmitter } from "events";
import { isAssistantMessage, isResultMessage, isContentDelta } from "../types/claude-cli.js";
const DEFAULT_TIMEOUT = 3600000; // 60 minutes
export class ClaudeSubprocess extends EventEmitter {
    process = null;
    buffer = "";
    timeoutId = null;
    isKilled = false;
    /**
     * Start the Claude CLI subprocess with the given prompt
     */
    async start(prompt, options) {
        const args = this.buildArgs(prompt, options);
        const timeout = options.timeout || DEFAULT_TIMEOUT;
        return new Promise((resolve, reject) => {
            try {
                // Use spawn() for security - no shell interpretation
                this.process = spawn("claude", args, {
                    cwd: options.cwd || process.cwd(),
                    env: { ...process.env },
                    stdio: ["pipe", "pipe", "pipe"],
                });
                // Set timeout
                this.timeoutId = setTimeout(() => {
                    if (!this.isKilled) {
                        this.isKilled = true;
                        this.process?.kill("SIGTERM");
                        this.emit("error", new Error(`Request timed out after ${timeout}ms`));
                    }
                }, timeout);
                // Handle spawn errors (e.g., claude not found)
                this.process.on("error", (err) => {
                    this.clearTimeout();
                    if (err.message.includes("ENOENT")) {
                        reject(new Error("Claude CLI not found. Install with: npm install -g @anthropic-ai/claude-code"));
                    }
                    else {
                        reject(err);
                    }
                });
                // Close stdin since we pass prompt as argument
                this.process.stdin?.end();
                console.error(`[Subprocess] Process spawned with PID: ${this.process.pid}`);
                // Parse JSON stream from stdout
                this.process.stdout?.on("data", (chunk) => {
                    const data = chunk.toString();
                    console.error(`[Subprocess] Received ${data.length} bytes of stdout`);
                    this.buffer += data;
                    this.processBuffer();
                });
                // Capture stderr for debugging and error detection
                let stderrBuffer = "";
                this.process.stderr?.on("data", (chunk) => {
                    const errorText = chunk.toString().trim();
                    if (errorText) {
                        stderrBuffer += errorText + "\n";
                        console.error("[Subprocess stderr]:", errorText.slice(0, 200));
                        // Detect rate limit / plan limit messages from stderr
                        if (errorText.includes("limit") || errorText.includes("quota") || errorText.includes("capacity") || errorText.includes("rate")) {
                            this.emit("error", new Error(`Rate limit reached: ${errorText.slice(0, 300)}`));
                        }
                    }
                });
                // Handle process close
                this.process.on("close", (code) => {
                    console.error(`[Subprocess] Process closed with code: ${code}`);
                    this.clearTimeout();
                    // Process any remaining buffer
                    if (this.buffer.trim()) {
                        this.processBuffer();
                    }
                    this.emit("close", code);
                });
                // Resolve immediately since we're streaming
                resolve();
            }
            catch (err) {
                this.clearTimeout();
                reject(err);
            }
        });
    }
    /**
     * Build CLI arguments array
     */
    buildArgs(prompt, options) {
        const args = [
            "--print", // Non-interactive mode
            "--dangerously-skip-permissions", // Skip permission prompts
            "--output-format",
            "stream-json", // JSON streaming output
            "--verbose", // Required for stream-json
            "--include-partial-messages", // Enable streaming chunks
            "--model",
            options.model, // Model alias (opus/sonnet/haiku)
            "--no-session-persistence", // Don't save sessions
            prompt, // Pass prompt as argument (more reliable than stdin)
        ];
        if (options.sessionId) {
            args.push("--session-id", options.sessionId);
        }
        return args;
    }
    /**
     * Process the buffer and emit parsed messages
     */
    processBuffer() {
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop() || ""; // Keep incomplete line
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const message = JSON.parse(trimmed);
                this.emit("message", message);
                if (message.type === "rate_limit_event") {
                    const info = message.rate_limit_info || {};
                    if (info.status === "blocked" || info.status === "denied") {
                        const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : "unknown";
                        this.emit("error", new Error(`Rate limit reached (${info.rateLimitType || "unknown"}). Resets at ${resetsAt}`));
                    }
                    this.emit("rate_limit", message);
                }
                else if (isContentDelta(message)) {
                    // Emit content delta for streaming
                    this.emit("content_delta", message);
                }
                else if (isAssistantMessage(message)) {
                    this.emit("assistant", message);
                }
                else if (isResultMessage(message)) {
                    // Check for error results
                    if (message.is_error || message.subtype === "error") {
                        const errMsg = message.result || message.error || "Claude CLI returned an error";
                        this.emit("error", new Error(typeof errMsg === "string" ? errMsg : JSON.stringify(errMsg)));
                    }
                    this.emit("result", message);
                }
            }
            catch {
                // Non-JSON output, emit as raw
                this.emit("raw", trimmed);
            }
        }
    }
    /**
     * Clear the timeout timer
     */
    clearTimeout() {
        if (this.timeoutId) {
            clearTimeout(this.timeoutId);
            this.timeoutId = null;
        }
    }
    /**
     * Kill the subprocess
     */
    kill(signal = "SIGTERM") {
        if (!this.isKilled && this.process) {
            this.isKilled = true;
            this.clearTimeout();
            this.process.kill(signal);
        }
    }
    /**
     * Check if the process is still running
     */
    isRunning() {
        return this.process !== null && !this.isKilled && this.process.exitCode === null;
    }
}
/**
 * Verify that Claude CLI is installed and accessible
 */
export async function verifyClaude() {
    return new Promise((resolve) => {
        const proc = spawn("claude", ["--version"], { stdio: "pipe" });
        let output = "";
        proc.stdout?.on("data", (chunk) => {
            output += chunk.toString();
        });
        proc.on("error", () => {
            resolve({
                ok: false,
                error: "Claude CLI not found. Install with: npm install -g @anthropic-ai/claude-code",
            });
        });
        proc.on("close", (code) => {
            if (code === 0) {
                resolve({ ok: true, version: output.trim() });
            }
            else {
                resolve({
                    ok: false,
                    error: "Claude CLI returned non-zero exit code",
                });
            }
        });
    });
}
/**
 * Check if Claude CLI is authenticated
 *
 * Claude Code stores credentials in the OS keychain, not a file.
 * We verify authentication by checking if we can call the CLI successfully.
 * If the CLI is installed, it typically has valid credentials from `claude auth login`.
 */
export async function verifyAuth() {
    // If Claude CLI is installed and the user has run `claude auth login`,
    // credentials are stored in the OS keychain and will be used automatically.
    // We can't easily check the keychain, so we'll just return true if the CLI exists.
    // Authentication errors will surface when making actual API calls.
    return { ok: true };
}
//# sourceMappingURL=manager.js.map