import type { OnboardingProgress, TimeFormat } from './entities/UserEntity';

export interface CreateUserDto {
  id?: string;
  name: string;
  email: string;
  password: string;
  /**
   * `false` when `password` is a random value the user will never see — the
   * Portal, OIDC and Hub-bridge provisioning paths — so `passwordSetAt` stays
   * null and account changes cannot demand it. Default: the user chose it.
   */
  passwordChosenByUser?: boolean;
  /**
   * `true` when the address came from an identity that vouches for it: a Portal sign-in or a
   * Hub-signed username. Stamps `emailProvenAt`, which the email link and the Hub bridge's
   * adoption by username require. Default: unproven, which is what an address typed into
   * signup is.
   */
  emailProven?: boolean;
  /**
   * `true` when the Hub signed this person in as its owner or an administrator. On a Memory that runs
   * under a Hub, only such a person's account may be the first one, which becomes administrator (see
   * {@link HubOwnerFirst}). Ignored on a standalone install and for every later account.
   */
  hubAdmin?: boolean;
  /**
   * IANA zone name. Omitted, the column default ('UTC') stands and
   * {@link ClientTimezoneInterceptor} adopts the first client zone it sees —
   * which is what every interactive signup path wants. Set it only where no
   * browser will ever reach the account, i.e. the seeder and `create-test-user`.
   */
  timezone?: string;
}

export interface UpdateUserDto {
  id?: string;
  name?: string;
  email?: string;
  password?: string;
  onboarded?: boolean;
  entityId?: string;
  timezone?: string;
  timeFormat?: TimeFormat;
  onboardingProgress?: OnboardingProgress | null;
}
