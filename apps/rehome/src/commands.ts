import {
	type CategorySummary,
	inventoryCategories,
	inventorySpace,
	isCommunity,
	repointPlan,
	type SpaceInventory,
} from "@colibri-social/community";
import { type HostSession, type PdsClient, XrpcError } from "@colibri-social/space";

export class UsageError extends Error {}

export class RefusedError extends Error {}

export class OutcomeUnknownError extends Error {}

export type Login = { identifier: string; password: string };

type AppPassword = { name: string; createdAt: string };

export type Deps = {
	pdsFor(did: string): Promise<PdsClient>;
	resolveDid(handleOrDid: string): Promise<string>;
	appviewEndpoint(did: string): Promise<string>;
	appPasswords(pds: PdsClient, session: HostSession): Promise<AppPassword[]>;
	fetch: typeof fetch;
	out(line: string): void;
};

const TAKE_OVER = "social.colibri.beta.community.takeOver";
const GET_COMMUNITY = "social.colibri.beta.community.getCommunity";
const SERVICE = "colibri_appview";
const TAKE_OVER_TIMEOUT_MS = 5 * 60 * 1000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const serviceOf = (did: string): string => {
	return `${did}#${SERVICE}`;
};

const describeError = (error: unknown): string => {
	return error instanceof Error ? error.message : String(error);
};

const signIn = async (pds: PdsClient, login: Login, who: string): Promise<HostSession> => {
	try {
		return await pds.login(login);
	} catch (error) {
		if (error instanceof XrpcError) {
			throw new RefusedError(`The ${who}'s sign-in was rejected: ${error.message}`);
		}

		throw new RefusedError(`Could not sign in as the ${who}: ${describeError(error)}`);
	}
};

const isScopeFailure = (error: unknown): boolean => {
	return (
		error instanceof XrpcError &&
		error.code === "InvalidToken" &&
		error.message.includes("Bad token scope")
	);
};

const SCOPE_MESSAGE =
	"The Space account signed in, but its Space calls were refused (InvalidToken, Bad token scope). " +
	"That is what a PDS answers to an app password. The Space account's side needs its full account password, " +
	"not an app password.";

type SpaceAccess = { did: string; pds: PdsClient; session: HostSession };

const openSpace = async (deps: Deps, space: string, login: Login): Promise<SpaceAccess> => {
	const did = await deps.resolveDid(space);
	const pds = await deps.pdsFor(did);
	const session = await signIn(pds, login, "Space account");

	if (session.did !== did) {
		throw new RefusedError(
			`${space} is ${did}, but the account signed in as ${session.did}. Give the Space account's own identifier and password.`,
		);
	}

	return { did, pds, session };
};

const inScope = async <T>(read: () => Promise<T>): Promise<T> => {
	try {
		return await read();
	} catch (error) {
		if (isScopeFailure(error)) throw new RefusedError(SCOPE_MESSAGE);

		throw error;
	}
};

const readInventory = (access: SpaceAccess): Promise<SpaceInventory> => {
	return inScope(() => inventorySpace({ pds: access.pds, session: access.session }, access.did));
};

const readCategories = (access: SpaceAccess): Promise<CategorySummary[]> => {
	return inScope(() =>
		inventoryCategories({ pds: access.pds, session: access.session }, access.did),
	);
};

const quoted = (category: CategorySummary): string => {
	return `${JSON.stringify(category.name)} (${category.rkey})`;
};

const ACCEPT_CATEGORY_RISK = "--accept-category-override-risk";

/** Prints every category and a warning naming those with overrides, which it returns. */
const printCategories = (deps: Deps, categories: readonly CategorySummary[]): CategorySummary[] => {
	if (categories.length === 0) {
		deps.out("Categories: none");

		return [];
	}

	deps.out("Categories:");

	for (const category of categories) {
		deps.out(
			`  ${quoted(category)}  ${category.overrides ? "carries permission overrides" : "no permission overrides"}`,
		);
	}

	const risky = categories.filter((category) => category.overrides);

	if (risky.length === 0) return [];

	deps.out(
		[
			`Warning: ${risky.length === 1 ? "this category carries" : "these categories carry"} permission overrides: ${risky.map(quoted).join(", ")}.`,
			"  Until the new AppView has swept the configuration space, its channels have no category scope there,",
			"  and a message already judged is not judged again when the category arrives. So on the new AppView:",
			"  - a past message that was allowed only through a category override can be refused for good,",
			"    and is then missing from the new AppView's index;",
			"  - a past message the old AppView refused because of a private category can be admitted and shown.",
			`  Check these categories before moving. takeover --apply refuses until you pass ${ACCEPT_CATEGORY_RISK}.`,
		].join("\n"),
	);

	return risky;
};

const endpointProblem = (endpoint: string, allowInsecure: boolean): string | null => {
	let url: URL;

	try {
		url = new URL(endpoint);
	} catch {
		return `${endpoint} is not a URL`;
	}

	if (url.protocol === "https:") return null;
	if (url.protocol !== "http:") return `${endpoint} is neither https nor http`;
	if (allowInsecure || LOOPBACK_HOSTS.has(url.hostname)) return null;

	return `${endpoint} is plain http to a host that is not loopback, so the login would cross the network unencrypted`;
};

const INSECURE_HINT =
	"Use an https endpoint, or pass --allow-insecure-appview to send it over plain http anyway.";

const managingAppOf = (policy: { $type: string; managingApp?: string }): string => {
	return policy.managingApp ?? "none";
};

const printInventory = (deps: Deps, inventory: SpaceInventory): void => {
	deps.out(`Space ${inventory.did}`);

	for (const space of inventory.spaces) {
		const policy = space.policy as { $type: string; managingApp?: string };

		deps.out(
			`  ${space.uri}  type ${space.spaceType}  policy ${policy.$type}  managed by ${managingAppOf(policy)}`,
		);
	}

	const community = inventory.community;

	deps.out(
		community
			? `community record: managingApp ${String(community.managingApp ?? "none")}, name ${JSON.stringify(community.name ?? null)}`
			: "community record: none",
	);

	deps.out(
		inventory.hostRecord
			? `community.host record: managingApp ${inventory.hostRecord.managingApp ?? "none"}`
			: "community.host record: none",
	);

	deps.out(
		isCommunity(inventory)
			? "This account is a community Space."
			: "This account is not a community Space: it lacks the four community spaces or the community record.",
	);
};

export const inventory = async (
	deps: Deps,
	input: { space: string; identifier: string; password: string },
): Promise<SpaceInventory> => {
	const access = await openSpace(deps, input.space, {
		identifier: input.identifier,
		password: input.password,
	});

	const found = await readInventory(access);

	printInventory(deps, found);
	printCategories(deps, await readCategories(access));

	return found;
};

const warnAboutAppPasswords = async (deps: Deps, access: SpaceAccess): Promise<void> => {
	const revoke =
		"Revoke any the old AppView could hold, in the account settings of the PDS that hosts the Space account.";

	let passwords: AppPassword[];

	try {
		passwords = await deps.appPasswords(access.pds, access.session);
	} catch (error) {
		deps.out(
			`Warning: could not list the Space account's app passwords (${describeError(error)}). ${revoke}`,
		);

		return;
	}

	if (passwords.length === 0) return;

	deps.out(
		`Warning: the Space account has ${passwords.length} app password${passwords.length === 1 ? "" : "s"}. App passwords survive a password change.`,
	);

	for (const password of passwords) {
		deps.out(`  ${password.name}  created ${password.createdAt}`);
	}

	deps.out(revoke);
};

const printPlan = (deps: Deps, inventory: SpaceInventory, to: string): void => {
	const plan = repointPlan(inventory, { did: to, aliases: [] });

	deps.out(`Space ${inventory.did} would move to ${to}.`);

	if (plan.policies.length === 0) {
		deps.out(`Nothing to repoint: every managed policy already names ${serviceOf(to)}.`);
	} else {
		deps.out(`Would repoint ${plan.policies.length} managed policies to ${serviceOf(to)}:`);

		for (const uri of plan.policies) deps.out(`  ${uri}`);
	}

	if (plan.untouched.length > 0) {
		deps.out("Left alone, because they are not managed by an AppView (member or personal policy):");

		for (const uri of plan.untouched) deps.out(`  ${uri}`);
	}

	const community = inventory.community?.managingApp;

	deps.out(
		plan.communityRecord
			? `community record: would change managingApp from ${typeof community === "string" ? community : "none"} to ${to}`
			: `community record: already names ${to}`,
	);

	const host = inventory.hostRecord?.managingApp;

	deps.out(
		plan.hostRecord
			? `community.host record: would change managingApp from ${host ?? "none"} to ${to}`
			: `community.host record: already names ${to}`,
	);
};

export const PASSWORD_CHANGE_STEPS = [
	"Refusing to apply: the previous AppView still holds this Space account's old password and can use it until it changes.",
	"First change the Space account's password, then rerun with --password-changed:",
	"  1. Change it with the PDS's emailed reset (requestPasswordReset then resetPassword, or the reset link on the PDS's account page). There is no call that changes it with the old password, so this tool does not do it for you.",
	"  2. Revoke the Space account's app passwords. A password change does not revoke them.",
	"  3. If the old AppView may still be running, wait two hours after the change before taking over. The session it already holds keeps working until its access token expires, and until then it can still write.",
].join("\n");

const serviceToken = async (
	pds: PdsClient,
	session: HostSession,
	audience: string,
	method: string,
): Promise<string> => {
	try {
		const answer = await session.run((auth) =>
			pds.xrpc.query<{ token: string }>(
				"com.atproto.server.getServiceAuth",
				{ aud: serviceOf(audience), lxm: method },
				auth,
			),
		);

		return answer.token;
	} catch (error) {
		throw new RefusedError(
			`The PDS would not issue a service token for ${method} to ${audience}: ${describeError(error)}`,
		);
	}
};

type Answer = { ok: boolean; status: number; body: Record<string, unknown> | null };

const answerOf = async (response: Response): Promise<Answer> => {
	const text = await response.text().catch(() => "");
	let body: Record<string, unknown> | null = null;

	try {
		const parsed: unknown = JSON.parse(text);

		if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
	} catch {}

	return { ok: response.ok, status: response.status, body };
};

const failureText = (answer: Answer): string => {
	const error = answer.body?.error;
	const message = answer.body?.message;

	if (typeof error === "string") {
		return typeof message === "string" ? `${error}: ${message}` : error;
	}

	return `HTTP ${answer.status}`;
};

/** Rejects with fetch's own error when no answer arrives, so the caller can say what that means. */
const call = async (
	deps: Deps,
	request: {
		url: string;
		method: "GET" | "POST";
		token: string;
		body?: unknown;
		timeoutMs?: number;
	},
): Promise<Answer> => {
	const headers: Record<string, string> = { authorization: `Bearer ${request.token}` };

	if (request.body !== undefined) headers["content-type"] = "application/json";

	const response = await deps.fetch(request.url, {
		method: request.method,
		headers,
		...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
		...(request.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(request.timeoutMs) }),
	});

	return answerOf(response);
};

export type TakeoverResult = "planned" | "moved" | "indexing";

export const takeover = async (
	deps: Deps,
	input: {
		space: string;
		to: string;
		apply: boolean;
		passwordChanged: boolean;
		allowInsecureAppview?: boolean;
		acceptCategoryOverrideRisk?: boolean;
		spaceLogin: Login;
		ownerLogin: Login;
	},
): Promise<TakeoverResult> => {
	if (input.apply && !input.passwordChanged) throw new RefusedError(PASSWORD_CHANGE_STEPS);

	const access = await openSpace(deps, input.space, input.spaceLogin);

	await warnAboutAppPasswords(deps, access);

	const found = await readInventory(access);

	if (!isCommunity(found)) {
		throw new RefusedError(
			`${access.did} is not a community Space: it lacks the four community spaces or the community record. Nothing to take over.`,
		);
	}

	printPlan(deps, found, input.to);

	const risky = printCategories(deps, await readCategories(access));
	const endpoint = await deps.appviewEndpoint(input.to);
	const insecure = endpointProblem(endpoint, input.allowInsecureAppview ?? false);
	const verifyLine = `colibri-rehome verify ${input.space} --expect ${input.to}`;

	deps.out(`The Space account's login will be sent to ${endpoint}`);

	if (!input.apply) {
		if (insecure) deps.out(`Warning: ${insecure}. --apply refuses to send it. ${INSECURE_HINT}`);

		deps.out("This was a plan only. Nothing was changed. Add --apply to take the Space over.");

		return "planned";
	}

	if (insecure) {
		throw new RefusedError(
			`Refusing to send the Space account's login: ${insecure}. ${INSECURE_HINT}`,
		);
	}

	if (risky.length > 0 && !input.acceptCategoryOverrideRisk) {
		throw new RefusedError(
			`Refusing to apply: ${risky.map(quoted).join(", ")} ${risky.length === 1 ? "carries" : "carry"} permission overrides, which the new AppView can judge differently for past messages (see the warning above). Check them, then rerun with ${ACCEPT_CATEGORY_RISK}.`,
		);
	}

	const ownerDid = await deps.resolveDid(input.ownerLogin.identifier);
	const ownerPds = await deps.pdsFor(ownerDid);
	const owner = await signIn(ownerPds, input.ownerLogin, "owner");
	const token = await serviceToken(ownerPds, owner, input.to, TAKE_OVER);

	let answer: Answer;

	try {
		answer = await call(deps, {
			url: `${endpoint}/xrpc/${TAKE_OVER}`,
			method: "POST",
			token,
			body: {
				did: access.did,
				identifier: input.spaceLogin.identifier,
				password: input.spaceLogin.password,
			},
			timeoutMs: TAKE_OVER_TIMEOUT_MS,
		});
	} catch (error) {
		throw new OutcomeUnknownError(
			`No answer came from ${endpoint} (${describeError(error)}), so the outcome is unknown: the takeover may or may not have happened. Running takeover again is safe. Check the Space with: ${verifyLine}`,
		);
	}

	if (!answer.ok && answer.body?.error === "IndexingPending") {
		deps.out(
			`Moved. ${input.to} now manages ${access.did}, and it is still indexing the Space, so it may not show it yet.`,
		);

		deps.out(`Check it again shortly with: ${verifyLine}`);

		return "indexing";
	}

	if (!answer.ok) {
		throw new RefusedError(`${input.to} refused the takeover: ${failureText(answer)}`);
	}

	deps.out(`Moved. ${input.to} now manages ${access.did}.`);
	deps.out(`Check it with: ${verifyLine}`);

	return "moved";
};

const namedProblem = (what: string, found: string | undefined, expected: string): string | null => {
	if (found === expected) return null;

	return `${what} names ${found ?? "no app"}, expected ${expected}`;
};

const checkCommunityOnB = async (
	deps: Deps,
	access: SpaceAccess,
	expected: string,
): Promise<string | null> => {
	try {
		const endpoint = await deps.appviewEndpoint(expected);
		const token = await serviceToken(access.pds, access.session, expected, GET_COMMUNITY);

		const answer = await call(deps, {
			url: `${endpoint}/xrpc/${GET_COMMUNITY}?community=${encodeURIComponent(access.did)}`,
			method: "GET",
			token,
		});

		if (!answer.ok) return `getCommunity on ${expected} failed: ${failureText(answer)}`;

		const community = answer.body?.community as
			| { did?: unknown; managingApp?: unknown }
			| undefined;

		if (!community || community.did !== access.did) {
			return `getCommunity on ${expected} did not return ${access.did}`;
		}

		if (typeof community.managingApp !== "string") {
			return `getCommunity on ${expected} answered without a managingApp`;
		}

		if (community.managingApp !== expected) {
			return `getCommunity on ${expected} says it is managed by ${community.managingApp}`;
		}

		return null;
	} catch (error) {
		return `getCommunity on ${expected} failed: ${describeError(error)}`;
	}
};

export const verify = async (
	deps: Deps,
	input: { space: string; expect: string; spaceLogin: Login },
): Promise<string[]> => {
	const access = await openSpace(deps, input.space, input.spaceLogin);
	const found = await readInventory(access);
	const problems: string[] = [];
	const service = serviceOf(input.expect);

	for (const space of found.spaces) {
		const policy = space.policy as { $type: string; managingApp?: string };

		if (policy.$type !== "com.atproto.managedspace.policy") continue;

		const problem = namedProblem(`policy of ${space.uri}`, policy.managingApp, service);

		if (problem) problems.push(problem);
	}

	if (found.community) {
		const app = found.community.managingApp;

		const problem = namedProblem(
			"community record",
			typeof app === "string" ? app : undefined,
			input.expect,
		);

		if (problem) problems.push(problem);
	} else {
		problems.push("community record is missing");
	}

	if (found.hostRecord) {
		const problem = namedProblem(
			"community.host record",
			found.hostRecord.managingApp,
			input.expect,
		);

		if (problem) problems.push(problem);
	} else {
		problems.push("community.host record is missing");
	}

	const onB = await checkCommunityOnB(deps, access, input.expect);

	if (onB) problems.push(onB);

	if (problems.length === 0) {
		deps.out(`Every managed policy, both records and getCommunity name ${input.expect}.`);
	} else {
		for (const problem of problems) deps.out(`Problem: ${problem}`);
	}

	return problems;
};

const COMMANDS = ["inventory", "takeover", "verify"];

/** Splits the positionals into command and space. Never repeats what was typed: it may be a password. */
export const readPositionals = (
	positionals: readonly string[],
): { command: string; space: string } => {
	const [command, space, ...extra] = positionals;

	if (!command || !COMMANDS.includes(command)) {
		throw new UsageError(`unknown command, expected one of ${COMMANDS.join(", ")}`);
	}

	if (!space) throw new UsageError(`${command} needs a <space>`);

	if (extra.length > 0) {
		throw new UsageError(
			`${extra.length} unexpected argument${extra.length === 1 ? "" : "s"} after <space> (not shown)`,
		);
	}

	return { command, space };
};
