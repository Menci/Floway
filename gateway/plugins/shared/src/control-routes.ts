export type PluginControlRoutesAuthMethod = 'session' | 'admin-key' | 'api-key';

export interface PluginControlRoutesUser {
  readonly id: number;
  readonly username: string;
  readonly email: string | null;
  readonly isAdmin: boolean;
}

export interface PluginControlRoutesAuth {
  readonly user: PluginControlRoutesUser;
  readonly authMethod: PluginControlRoutesAuthMethod;
  readonly apiKeyId: string | null;
}

export interface PluginControlRoutesVars {
  readonly auth: PluginControlRoutesAuth;
}
