import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectAddresses,
  readDefaultGateway,
  queryNatPmpAddress,
  buildNetworkReport,
} from "./direct-network.mjs";

export async function runDoctor(
  args,
  {
    collect = collectAddresses,
    gateway = readDefaultGateway,
    query = queryNatPmpAddress,
  } = {},
) {
  const options = args[0] === "--" ? args.slice(1) : args;
  if (
    new Set(options).size !== options.length ||
    options.some((arg) => !["--router-info", "--show-addresses"].includes(arg))
  )
    throw new Error(
      "Использование: pnpm direct:doctor -- [--router-info] [--show-addresses]",
    );
  let router = { status: "NOT_QUERIED" };
  if (options.includes("--router-info")) {
    const address = await gateway();
    router = address
      ? await query({ gateway: address })
      : { status: "LOCAL_GATEWAY_NOT_IDENTIFIED" };
  }
  return buildNetworkReport(
    collect(),
    router,
    options.includes("--show-addresses"),
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    console.log(
      JSON.stringify(await runDoctor(process.argv.slice(2)), null, 2),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
