import net from "node:net";
import { currentAbortSignal } from "../../../abort.js";
import { DeviceError } from "../../types.js";
import {
  type PlistValue,
  normalizeIosUdid,
  parsePlistXml,
  serializePlistXml,
} from "./resigner.js";

export { normalizeIosUdid };

const DEFAULT_USBMUXD_SOCKET = "/var/run/usbmuxd";
const USBMUX_PROTOCOL_PLIST = 1;
const USBMUX_MESSAGE_PLIST = 8;
const USBMUX_HEADER_BYTES = 16;
const USBMUX_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

export interface UsbmuxDevice {
  deviceId: number;
  serialNumber: string;
  connectionType: string;
}

export interface UsbmuxForwarderStartOptions {
  socketPath?: string;
  localPort?: number;
  handshakeTimeoutMs?: number;
  onConnectionError?: (err: Error) => void;
}

export interface UsbmuxForwarderHandle {
  localPort: number;
  deviceId: number;
  close(): Promise<void>;
}

export function htons(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid TCP port for htons: ${port}`);
  }
  return ((port & 0xff) << 8) | ((port >> 8) & 0xff);
}

export function encodeUsbmuxPacket(tag: number, plistXml: string): Buffer {
  const payload = Buffer.from(plistXml, "utf8");
  const totalLength = USBMUX_HEADER_BYTES + payload.length;
  const header = Buffer.alloc(USBMUX_HEADER_BYTES);
  header.writeUInt32LE(totalLength, 0);
  header.writeUInt32LE(USBMUX_PROTOCOL_PLIST, 4);
  header.writeUInt32LE(USBMUX_MESSAGE_PLIST, 8);
  header.writeUInt32LE(tag >>> 0, 12);
  return Buffer.concat([header, payload]);
}

function asDict(val: PlistValue | undefined): Record<string, PlistValue> | null {
  if (!val || typeof val !== "object" || Array.isArray(val) || val instanceof Date || Buffer.isBuffer(val)) {
    return null;
  }
  return val;
}

function readSingleUsbmuxFrameAndPromote(
  socket: net.Socket,
  timeoutMs: number,
  onFrame: (payload: PlistValue, trailing: Buffer) => void,
  onError: (err: Error) => void,
): void {
  let settled = false;
  let buffer: Buffer = Buffer.alloc(0);

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    onError(DeviceError.timeout(`Timed out waiting for usbmuxd response after ${timeoutMs} ms.`));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    socket.removeListener("data", onData);
    socket.removeListener("error", onSocketError);
    socket.removeListener("close", onSocketClose);
  };

  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    onError(err);
  };

  const onSocketError = (err: Error) => {
    fail(DeviceError.unreachable(`usbmuxd socket error: ${err.message}`));
  };

  const onSocketClose = () => {
    fail(DeviceError.unreachable("usbmuxd socket closed before completing handshake."));
  };

  const onData = (chunk: Buffer) => {
    if (settled) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (buffer.length < USBMUX_HEADER_BYTES) return;

    const frameLength = buffer.readUInt32LE(0);
    if (frameLength < USBMUX_HEADER_BYTES || frameLength > USBMUX_MAX_FRAME_BYTES) {
      fail(DeviceError.unreachable(`Invalid usbmuxd frame length: ${frameLength}`));
      return;
    }
    if (buffer.length < frameLength) return;

    const version = buffer.readUInt32LE(4);
    const message = buffer.readUInt32LE(8);
    if (version !== USBMUX_PROTOCOL_PLIST || message !== USBMUX_MESSAGE_PLIST) {
      fail(
        DeviceError.unreachable(
          `Unexpected usbmuxd packet header (version=${version}, message=${message}).`,
        ),
      );
      return;
    }

    // Pause socket and detach handshake listeners synchronously BEFORE handing off trailing bytes
    socket.pause();
    settled = true;
    cleanup();

    const xml = buffer.subarray(USBMUX_HEADER_BYTES, frameLength).toString("utf8");
    const trailing =
      buffer.length > frameLength ? Buffer.from(buffer.subarray(frameLength)) : Buffer.alloc(0);

    let parsed: PlistValue;
    try {
      parsed = parsePlistXml(xml);
    } catch (err) {
      onError(
        DeviceError.unreachable(
          `Failed to parse usbmuxd plist response: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    onFrame(parsed, trailing);
  };

  socket.on("data", onData);
  socket.on("error", onSocketError);
  socket.on("close", onSocketClose);
}

export async function listUsbmuxDevices(
  socketPath: string = DEFAULT_USBMUXD_SOCKET,
  timeoutMs: number = DEFAULT_HANDSHAKE_TIMEOUT_MS,
): Promise<UsbmuxDevice[]> {
  const extSignal = currentAbortSignal();
  if (extSignal?.aborted) {
    throw DeviceError.timeout("usbmuxd ListDevices cancelled.");
  }
  return new Promise<UsbmuxDevice[]>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let finished = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      extSignal?.removeEventListener("abort", onAbort);
    };

    const done = (err: Error | null, devices?: UsbmuxDevice[]) => {
      if (finished) return;
      finished = true;
      cleanup();
      socket.destroy();
      if (err) reject(err);
      else resolve(devices ?? []);
    };

    const onAbort = () => {
      done(DeviceError.timeout("usbmuxd ListDevices cancelled."));
    };
    extSignal?.addEventListener("abort", onAbort, { once: true });

    connectTimer = setTimeout(() => {
      done(DeviceError.timeout(`Timed out connecting to usbmuxd at "${socketPath}" after ${timeoutMs}ms.`));
    }, timeoutMs);
    connectTimer.unref();

    const onPreConnectError = (err: Error) => {
      done(
        DeviceError.unreachable(
          `Failed to connect to usbmuxd at "${socketPath}": ${err.message}`,
        ),
      );
    };

    socket.once("connect", () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      socket.removeListener("error", onPreConnectError);

      const reqXml = serializePlistXml({
        MessageType: "ListDevices",
        ClientVersionString: "tea-mcp",
        ProgName: "tea-mcp",
        kLibUSBMuxVersion: 3,
      });
      socket.write(encodeUsbmuxPacket(1, reqXml));

      readSingleUsbmuxFrameAndPromote(
        socket,
        timeoutMs,
        (payload) => {
          const dict = asDict(payload);
          const list = dict && Array.isArray(dict.DeviceList) ? dict.DeviceList : [];
          const devices: UsbmuxDevice[] = [];
          for (const rawEntry of list) {
            const entry = asDict(rawEntry);
            if (!entry) continue;
            const props = asDict(entry.Properties);
            const deviceId =
              typeof props?.DeviceID === "number"
                ? props.DeviceID
                : typeof entry.DeviceID === "number"
                  ? entry.DeviceID
                  : NaN;
            const serialNumber =
              typeof props?.SerialNumber === "string" ? props.SerialNumber.trim() : "";
            const connectionType =
              typeof props?.ConnectionType === "string" ? props.ConnectionType.trim() : "";
            if (Number.isFinite(deviceId) && serialNumber) {
              devices.push({ deviceId, serialNumber, connectionType });
            }
          }
          done(null, devices);
        },
        (err) => done(err),
      );
    });

    socket.once("error", onPreConnectError);
  });
}

function formatConnectResultError(resultCode: number, devicePort: number): DeviceError {
  if (resultCode === 2) {
    return DeviceError.unreachable(
      "usbmuxd Connect failed: target USB device was not found or disconnected (Result=2).",
    );
  }
  if (resultCode === 3) {
    return DeviceError.unreachable(
      `usbmuxd Connect refused on device port ${devicePort} (Result=3; helper HTTP server may not be listening yet).`,
    );
  }
  return DeviceError.unreachable(
    `usbmuxd Connect failed for device port ${devicePort} (Result=${resultCode}).`,
  );
}

export class UsbmuxForwarder {
  private nextTag = 2;

  async listDevices(
    socketPath: string = DEFAULT_USBMUXD_SOCKET,
    timeoutMs: number = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  ): Promise<UsbmuxDevice[]> {
    return listUsbmuxDevices(socketPath, timeoutMs);
  }

  async start(
    udid: string,
    devicePort: number,
    opts?: UsbmuxForwarderStartOptions,
  ): Promise<UsbmuxForwarderHandle> {
    if (!Number.isInteger(devicePort) || devicePort < 1 || devicePort > 65535) {
      throw DeviceError.failure("invalid_argument", `Invalid device port: ${devicePort}`);
    }
    const socketPath = opts?.socketPath ?? DEFAULT_USBMUXD_SOCKET;
    const handshakeTimeoutMs = opts?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const normalizedTarget = normalizeIosUdid(udid);

    const devices = await this.listDevices(socketPath, handshakeTimeoutMs);
    const matching = devices.filter((d) => normalizeIosUdid(d.serialNumber) === normalizedTarget);
    const usbMatch = matching.find((d) => d.connectionType.toUpperCase() === "USB");

    if (!usbMatch) {
      if (matching.length > 0) {
        const types = Array.from(new Set(matching.map((m) => m.connectionType || "unknown"))).join(
          ", ",
        );
        throw DeviceError.unreachable(
          `Device ${udid} is visible in usbmuxd only over ${types}, not USB. Connect the device with a USB cable.`,
        );
      }
      throw DeviceError.unreachable(
        `Device ${udid} was not found in usbmuxd over USB. Ensure the device is unlocked, trusted, and connected via USB.`,
      );
    }

    const activeSockets = new Set<net.Socket>();
    let closed = false;

    const server = net.createServer((clientSocket) => {
      if (closed) {
        clientSocket.destroy();
        return;
      }
      // Keep incoming client bytes buffered until usbmuxd Connect returns Result=0
      clientSocket.pause();
      activeSockets.add(clientSocket);
      clientSocket.once("close", () => activeSockets.delete(clientSocket));

      const muxSocket = net.createConnection(socketPath);
      activeSockets.add(muxSocket);
      muxSocket.once("close", () => activeSockets.delete(muxSocket));

      const abortPair = (err?: Error) => {
        if (err) opts?.onConnectionError?.(err);
        if (!muxSocket.destroyed) muxSocket.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };

      const onPrePromoteClientError = () => abortPair();
      const onPreConnectError = (err: Error) => {
        abortPair(DeviceError.unreachable(`usbmuxd Connect socket error: ${err.message}`));
      };

      clientSocket.once("error", onPrePromoteClientError);
      muxSocket.once("error", onPreConnectError);

      muxSocket.once("connect", () => {
        muxSocket.removeListener("error", onPreConnectError);
        if (closed || clientSocket.destroyed) {
          abortPair();
          return;
        }
        const tag = this.nextTag++;
        const reqXml = serializePlistXml({
          MessageType: "Connect",
          ClientVersionString: "tea-mcp",
          ProgName: "tea-mcp",
          DeviceID: usbMatch.deviceId,
          PortNumber: htons(devicePort),
        });
        muxSocket.write(encodeUsbmuxPacket(tag, reqXml));

        readSingleUsbmuxFrameAndPromote(
          muxSocket,
          handshakeTimeoutMs,
          (payload, trailing) => {
            if (closed || clientSocket.destroyed) {
              abortPair();
              return;
            }
            const dict = asDict(payload);
            const msgType = typeof dict?.MessageType === "string" ? dict.MessageType : "";
            const resultCode = typeof dict?.Number === "number" ? dict.Number : -1;
            if (msgType !== "Result" || resultCode !== 0) {
              abortPair(formatConnectResultError(resultCode, devicePort));
              return;
            }

            // Lossless stream promotion: push back any TCP payload coalesced after the plist frame
            if (trailing.length > 0) {
              muxSocket.unshift(trailing);
            }

            clientSocket.removeListener("error", onPrePromoteClientError);
            muxSocket.on("error", () => {
              if (!clientSocket.destroyed) clientSocket.destroy();
            });
            clientSocket.on("error", () => {
              if (!muxSocket.destroyed) muxSocket.destroy();
            });
            clientSocket.once("close", () => {
              if (!muxSocket.destroyed) muxSocket.destroy();
            });

            muxSocket.pipe(clientSocket);
            clientSocket.pipe(muxSocket);
          },
          (err) => abortPair(err),
        );
      });
    });

    server.unref();

    const localPort = await new Promise<number>((resolve, reject) => {
      server.once("error", (err) => {
        reject(
          DeviceError.unreachable(
            `Failed to bind local usbmuxd forwarder port: ${err.message}`,
          ),
        );
      });
      server.listen(opts?.localPort ?? 0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close(() =>
            reject(DeviceError.unreachable("Failed to determine local usbmuxd forwarder port.")),
          );
          return;
        }
        resolve(addr.port);
      });
    });

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    };

    return {
      localPort,
      deviceId: usbMatch.deviceId,
      close,
    };
  }
}
