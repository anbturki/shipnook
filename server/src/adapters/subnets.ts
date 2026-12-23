const BLOCK_ADDRESSES = 8;
const BLOCK_PREFIX = 29;
const IPV4_BITS = 32;
const GATE_OFFSET = 2;
const CONTAINER_OFFSET = 3;

export interface Subnet {
  readonly cidr: string;
  readonly gate: string;
  readonly container: string;
}

function numberOf(address: string): number {
  return address
    .split(".")
    .reduce((total, part) => total * 256 + Number(part), 0);
}

function addressOf(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
}

/** The pool cut into blocks of eight addresses, one for each network. */
export function* subnetsOf(pool: string): Generator<Subnet> {
  const [network = "", prefix = ""] = pool.split("/");
  const first = numberOf(network);
  const count = 2 ** (IPV4_BITS - Number(prefix)) / BLOCK_ADDRESSES;
  for (let index = 0; index < count; index += 1) {
    const start = first + index * BLOCK_ADDRESSES;
    yield {
      cidr: `${addressOf(start)}/${BLOCK_PREFIX}`,
      gate: addressOf(start + GATE_OFFSET),
      container: addressOf(start + CONTAINER_OFFSET),
    };
  }
}
