import type * as Viem from 'viem' with { 'resolution-mode': 'import' };
import type * as ViemChains from 'viem/chains' with { 'resolution-mode': 'import' };

/**
 * Single entry point for viem inside this block.
 *
 * Medusa/Mercur backends compile to CommonJS (`"module": "Node16"` in a scaffolded
 * Mercur 2.4 app), and viem publishes its type declarations as ES modules. A plain
 * `import { getAddress } from 'viem'` therefore fails `medusa build` with TS1479,
 * even though `require('viem')` loads viem's CommonJS build fine at runtime.
 *
 * So: types come from viem's declarations through a type-only import with an
 * explicit resolution mode (allowed from CommonJS), and the runtime value is
 * viem's CommonJS build.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const viem: typeof Viem = require('viem');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const viemChains: typeof ViemChains = require('viem/chains');

export const {
    createPublicClient,
    decodeEventLog,
    decodeFunctionData,
    encodeFunctionData,
    getAbiItem,
    getAddress,
    http,
    isAddress,
    keccak256,
    parseTransaction,
    recoverTransactionAddress,
    zeroAddress,
} = viem;

export const { base } = viemChains;

export type Hex = Viem.Hex;
export type PublicClient = Viem.PublicClient;
export type TransactionSerialized = Viem.TransactionSerialized;
