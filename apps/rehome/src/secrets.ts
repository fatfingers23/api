import { UsageError } from "./commands.js";

export type SecretKey = "spaceIdentifier" | "spacePassword" | "ownerIdentifier" | "ownerPassword";

const SECRET_ENV: Record<SecretKey, string> = {
	spaceIdentifier: "REHOME_SPACE_IDENTIFIER",
	spacePassword: "REHOME_SPACE_PASSWORD",
	ownerIdentifier: "REHOME_OWNER_IDENTIFIER",
	ownerPassword: "REHOME_OWNER_PASSWORD",
};

const LABELS: Record<SecretKey, string> = {
	spaceIdentifier: "Space account handle or DID",
	spacePassword: "Space account FULL password (an app password does not work here)",
	ownerIdentifier: "Your own handle or DID (the owner)",
	ownerPassword: "Your own password or an app password (the owner)",
};

export type SecretPrompt = (request: {
	key: SecretKey;
	label: string;
	hidden: boolean;
	initial?: string;
}) => Promise<string>;

const SECRET_FLAG = /^--(?:[a-z]+-)*(password|identifier)(?:=|$)/;

export const rejectSecretFlags = (argv: readonly string[]): void => {
	for (const argument of argv) {
		const flag = argument.split("=")[0] as string;

		if (SECRET_FLAG.test(argument)) {
			throw new UsageError(
				`${flag} is not accepted: logins never go on the command line. Set ${Object.values(SECRET_ENV).join(", ")} in the environment, or leave them unset to be asked.`,
			);
		}
	}
};

export const resolveSecrets = async <Key extends SecretKey>(
	keys: readonly Key[],
	options: {
		env: Record<string, string | undefined>;
		interactive: boolean;
		ask: SecretPrompt;
		defaults?: Partial<Record<SecretKey, string>>;
	},
): Promise<Record<Key, string>> => {
	const resolved = {} as Record<Key, string>;

	for (const key of keys) {
		const fromEnv = options.env[SECRET_ENV[key]];

		if (fromEnv) {
			resolved[key] = fromEnv;

			continue;
		}

		if (!options.interactive) {
			throw new UsageError(`${SECRET_ENV[key]} is not set and there is no terminal to ask on`);
		}

		const initial = options.defaults?.[key];

		const answer = await options.ask({
			key,
			label: LABELS[key],
			hidden: key.endsWith("Password"),
			...(initial === undefined ? {} : { initial }),
		});

		if (!answer) throw new UsageError(`${SECRET_ENV[key]} was left empty`);

		resolved[key] = answer;
	}

	return resolved;
};
