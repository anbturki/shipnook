import { createServer } from "node:http";
import { pino } from "pino";

const logger = pino();
const name = process.env.GREETING_NAME ?? "nobody yet";

createServer((request, response) => {
  if (request.url === "/health") return response.end("ok");
  logger.info({ path: request.url }, "a visit");
  response.end(`Hello, ${name}\n`);
}).listen(process.env.PORT, process.env.HOST);
