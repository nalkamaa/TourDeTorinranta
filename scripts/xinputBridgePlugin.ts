import { spawn, ChildProcess } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

export interface XInputBridgeSnapshot {
  connected: boolean;
  slot: number;
  subType: number;
  lx: number;
  lt: number;
  rt: number;
  buttons: number;
  ts: number;
}

const DISCONNECTED_SNAPSHOT: XInputBridgeSnapshot = {
  connected: false,
  slot: -1,
  subType: 0,
  lx: 0,
  lt: 0,
  rt: 0,
  buttons: 0,
  ts: 0,
};

// Persistent ~120 Hz native Windows XInput poller using xinput1_4.dll.
// Bypasses Chromium's WGI (Windows.Gaming.Input.Gamepad) blind spot for
// XINPUT_DEVSUBTYPE_WHEEL (0x02) devices like Thrustmaster Ferrari 458 Italia (VID 24C6 / PID 5B03).
const PS_POLLER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public class OuluXInputBridge {
  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_GAMEPAD {
    public ushort wButtons;
    public byte bLeftTrigger;
    public byte bRightTrigger;
    public short sThumbLX;
    public short sThumbLY;
    public short sThumbRX;
    public short sThumbRY;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_STATE {
    public uint dwPacketNumber;
    public XINPUT_GAMEPAD Gamepad;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_VIBRATION {
    public ushort wLeftMotorSpeed;
    public ushort wRightMotorSpeed;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_CAPABILITIES {
    public byte Type;
    public byte SubType;
    public ushort Flags;
    public XINPUT_GAMEPAD Gamepad;
    public XINPUT_VIBRATION Vibration;
  }

  [DllImport("xinput1_4.dll")]
  public static extern uint XInputGetState(uint dwUserIndex, out XINPUT_STATE pState);

  [DllImport("xinput1_4.dll")]
  public static extern uint XInputGetCapabilities(uint dwUserIndex, uint dwFlags, out XINPUT_CAPABILITIES pCaps);

  public static void RunLoop() {
    int lastSlot = -2;
    uint lastPkt = 0;
    int lastSubType = -1;
    long lastEmitTick = 0;

    while (true) {
      int chosenSlot = -1;
      int chosenSubType = 0;
      XINPUT_STATE chosenState = new XINPUT_STATE();

      for (uint i = 0; i < 4; i++) {
        XINPUT_STATE st;
        if (XInputGetState(i, out st) == 0) {
          XINPUT_CAPABILITIES caps;
          int subType = 1;
          if (XInputGetCapabilities(i, 0, out caps) == 0) {
            subType = caps.SubType;
          }
          // Prefer racing wheel subtype (0x02), otherwise first connected XInput slot
          if (subType == 2) {
            chosenSlot = (int)i;
            chosenSubType = subType;
            chosenState = st;
            break;
          }
          if (chosenSlot == -1) {
            chosenSlot = (int)i;
            chosenSubType = subType;
            chosenState = st;
          }
        }
      }

      long now = Environment.TickCount;
      bool changed = (chosenSlot != lastSlot) || (chosenSubType != lastSubType) ||
                     (chosenSlot >= 0 && chosenState.dwPacketNumber != lastPkt);
      bool heartbeat = (now - lastEmitTick) >= 250 || now < lastEmitTick;

      if (changed || heartbeat) {
        lastSlot = chosenSlot;
        lastSubType = chosenSubType;
        if (chosenSlot >= 0) {
          lastPkt = chosenState.dwPacketNumber;
          Console.WriteLine(string.Format(
            "{{\\"connected\\":true,\\"slot\\":{0},\\"subType\\":{1},\\"lx\\":{2},\\"lt\\":{3},\\"rt\\":{4},\\"buttons\\":{5}}}",
            chosenSlot,
            chosenSubType,
            chosenState.Gamepad.sThumbLX,
            chosenState.Gamepad.bLeftTrigger,
            chosenState.Gamepad.bRightTrigger,
            chosenState.Gamepad.wButtons
          ));
        } else {
          lastPkt = 0;
          Console.WriteLine("{\\"connected\\":false,\\"slot\\":-1,\\"subType\\":0,\\"lx\\":0,\\"lt\\":0,\\"rt\\":0,\\"buttons\\":0}");
        }
        Console.Out.Flush();
        lastEmitTick = now;
      }

      Thread.Sleep(chosenSlot >= 0 ? 8 : 250);
    }
  }
}
'@
Add-Type -TypeDefinition $code
[OuluXInputBridge]::RunLoop()
`;

export function xinputBridgePlugin(): Plugin {
  let child: ChildProcess | null = null;
  let latest: XInputBridgeSnapshot = { ...DISCONNECTED_SNAPSHOT };
  const clients = new Set<ServerResponse>();
  let lineBuffer = '';
  let stopped = false;

  const broadcast = (snap: XInputBridgeSnapshot) => {
    const payload = `data: ${JSON.stringify(snap)}\n\n`;
    for (const res of clients) {
      if (!res.writableEnded) {
        res.write(payload);
      } else {
        clients.delete(res);
      }
    }
  };

  const stopPoller = () => {
    stopped = true;
    for (const res of clients) {
      if (!res.writableEnded) {
        res.end();
      }
    }
    clients.clear();
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore teardown errors
      }
    }
    child = null;
  };

  const startPoller = () => {
    if (process.platform !== 'win32' || child || stopped) return;

    const encoded = Buffer.from(PS_POLLER_SCRIPT, 'utf16le').toString('base64');
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    child = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      lineBuffer += chunk;
      let idx = lineBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = lineBuffer.slice(0, idx).trim();
        lineBuffer = lineBuffer.slice(idx + 1);
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            const parsed = JSON.parse(line) as Omit<XInputBridgeSnapshot, 'ts'>;
            latest = { ...parsed, ts: Date.now() };
            broadcast(latest);
          } catch {
            // Ignore malformed line
          }
        }
        idx = lineBuffer.indexOf('\n');
      }
    });

    proc.on('exit', () => {
      if (child === proc) {
        child = null;
      }
      if (!stopped) {
        latest = { ...DISCONNECTED_SNAPSHOT, ts: Date.now() };
        broadcast(latest);
      }
    });
  };

  const attachRoutes = (
    middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
    httpServer: { once: (event: string, listener: () => void) => void } | null
  ) => {
    stopped = false;
    startPoller();

    httpServer?.once('close', stopPoller);
    process.once('exit', stopPoller);

    middlewares.use((req, res, next) => {
      const url = (req.url ?? '').split('?')[0];

      if (url === '/__xinput_state') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(latest));
        return;
      }

      if (url === '/__xinput_stream') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify(latest)}\n\n`);
        clients.add(res);
        req.on('close', () => {
          clients.delete(res);
        });
        return;
      }

      next();
    });
  };

  return {
    name: 'oulu-native-xinput-bridge',
    configureServer(server) {
      attachRoutes(server.middlewares, server.httpServer);
    },
    configurePreviewServer(server) {
      attachRoutes(server.middlewares, server.httpServer);
    },
  };
}
