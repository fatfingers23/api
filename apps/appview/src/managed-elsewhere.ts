import { type CommunityWriter, managedElsewhere } from "@colibri-social/community";
import type { AppContext } from "./context.js";

export class ManagedElsewhereError extends Error {
	readonly community: string;

	constructor(community: string) {
		super(`${community} is managed by another AppView`);
		this.name = "ManagedElsewhereError";
		this.community = community;
	}
}

const READING = new Set<PropertyKey>(["spaces", "currentRecord", "currentRecordsIn", "withRecord"]);

export type SweepWriter = {
	writer: CommunityWriter;
	/** True once a write was refused because another AppView manages the community. */
	skipped: () => boolean;
};

/**
 * A view of the community writer for startup sweeps. Only the known read
 * methods pass straight through; anything else counts as a write and first
 * asks the PDS who manages the Space, refusing (throwing ManagedElsewhereError)
 * when that is another AppView, so a sweep never writes with leftover
 * credentials into a Space that has moved. Library helpers may swallow that
 * error per item, so callers read skipped() instead of relying on it
 * propagating. A community with nothing to repair costs no extra PDS
 * round-trip. A failed check propagates and the write does not happen.
 */
export const sweepWriter = (ctx: AppContext, community: string): SweepWriter => {
	let verdict: Promise<void> | null = null;
	let moved = false;

	const check = (): Promise<void> => {
		verdict ??= (async () => {
			const host = await ctx.credentials.connect(community);

			if (await managedElsewhere(host, community, ctx.config.appviewDids)) {
				moved = true;

				throw new ManagedElsewhereError(community);
			}
		})();

		return verdict;
	};

	const writer = new Proxy(ctx.writer, {
		get: (target, property) => {
			const value = Reflect.get(target, property, target);

			if (typeof value !== "function") return value;

			if (READING.has(property)) return value.bind(target);

			return async (...args: unknown[]) => {
				await check();

				return Reflect.apply(value, target, args);
			};
		},
	});

	return { writer, skipped: () => moved };
};
