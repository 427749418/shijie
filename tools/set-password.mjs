// 首次设置请运行 node tools/set-password.mjs，或提供 SHIJIE_PASSWORD 环境变量。
import { randomBytes, scryptSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };      // server.mjs 用同样的参数校验
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";       // 去掉容易看错的 l、i、o、0、1

function generate() {
  const group = () => Array.from(randomBytes(4), (b) => ALPHABET[b % ALPHABET.length]).join("");
  return `${group()}-${group()}-${group()}-${group()}`;
}

const password = process.env.SHIJIE_PASSWORD || generate();
if (password.length < 8) {
  console.error("密码至少 8 位");
  process.exit(1);
}
const salt = randomBytes(16);
const hash = scryptSync(password, salt, PARAMS.keylen, PARAMS);
writeFileSync(resolve(ROOT, "auth.json"), JSON.stringify({
  salt: salt.toString("hex"), hash: hash.toString("hex"), N: PARAMS.N, r: PARAMS.r, p: PARAMS.p,
}, null, 2) + "\n", {mode:0o600});
if (!process.env.SHIJIE_PASSWORD) console.log('请保存这次生成的密码：',password);
