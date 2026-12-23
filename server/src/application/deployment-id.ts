import { randomBytes } from "node:crypto";

const ID_BYTES = 12;
export const DEPLOYMENT_ID = /^d[0-9a-f]{24}$/;

/** Long enough that nobody guesses the address of a deployment. */
export const newDeploymentId = () =>
  `d${randomBytes(ID_BYTES).toString("hex")}`;
