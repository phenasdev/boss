import type { Socket } from "node:net";

/**
 * Newline-delimited JSON framing over a socket. Tolerates \r\n (Windows
 * writers) by trimming the trailing \r before parse.
 */
export function writeFrame(socket: Socket, value: unknown): void {
  socket.write(JSON.stringify(value) + "\n");
}

export function onFrames(
  socket: Socket,
  handler: (value: unknown) => void,
  onError?: (err: Error) => void,
): void {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx < 0) break;
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      try {
        handler(JSON.parse(line));
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}
