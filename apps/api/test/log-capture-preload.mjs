// Test-only preload: records bytes written to stdout/stderr so redaction tests can inspect logs.
import { Buffer } from "node:buffer";
// sonic-boom binds fs.writeSync at module load, so this must run via execArgv --import.
import fs from "node:fs";

const captured = [];
globalThis.__gramCapturedLogs = captured;

function record(fd, data) {
  if (fd !== 1 && fd !== 2) return;
  if (typeof data === "string") captured.push(data);
  else if (ArrayBuffer.isView(data)) captured.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8"));
}

const origSync = fs.writeSync;
fs.writeSync = function (fd, data, ...rest) {
  record(fd, data);
  return origSync.call(fs, fd, data, ...rest);
};
const origWrite = fs.write;
fs.write = function (fd, data, ...rest) {
  record(fd, data);
  return origWrite.call(fs, fd, data, ...rest);
};
