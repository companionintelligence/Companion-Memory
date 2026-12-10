import { JwtService } from '@nestjs/jwt';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { SYSTEM_USER } from '@ci/common/context';
import { UserEntity, UserService } from '@ci/domains/user';

import { ScratchDatabase, scratchDatabaseAvailability } from '../../__tests__/support/scratchDatabase';
import { SessionEntity } from '../entities/SessionEntity';
import { AuthService } from '../services/AuthService';
import { JwtStrategy } from '../services/JwtStrategy';
import { type JwtPayload } from '../types';

/**
 * An access token against real Postgres: it stops working when the session it was minted for is
 * signed out, and keeps working for as long as that session is signed in.
 *
 * Access tokens live five minutes and carry their session's id (`sid`). JwtStrategy looks that session
 * up, so a sign-out or a password change on another device ends the token at once, as Settings says.
 *
 * Run it with `make test-db ARGS=src/domains/auth/__tests__/AccessTokenSession.integration.spec.ts`
 * (or with `PIPELINE_TEST_ADMIN_DATABASE_URL` set); it makes, migrates and drops its own database.
 */

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  // Printed once, so a skipped suite is never mistaken for a passing one.
  console.warn(`[auth/AccessTokenSession.integration] SKIPPED: ${availability.reason}`);
}

// Creating the scratch database applies every migration, which takes minutes on a loaded machine.
jest.setTimeout(600_000);

const BROWSER = { ip: '127.0.0.1', userAgent: 'Chrome/146' };

/** A second has to pass between two signings of one session, or the second token is the first, byte for byte. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100 - (Date.now() % 1000)));

describeWithDatabase(
  `Access tokens and their session, against real Postgres (${availability.target})`,
  () => {
    let scratch: ScratchDatabase;
    let dataSource: DataSource;
    let jwtService: JwtService;
    let authService: AuthService;
    let strategy: JwtStrategy;
    let userId: string;
    let otherUserId: string;

    /** Sign in as a browser does: a session row and cookie, and an access token minted for that session. */
    const signIn = async (user = userId) => {
      const issued = await authService.issueSessionToken(user, BROWSER);

      return { ...issued, accessToken: authService.issueAccessToken(user, issued.sessionId) };
    };

    /** The account a bearer `accessToken` authenticates as, or null. */
    const bearer = async (accessToken: string): Promise<string | null> => {
      const user = await strategy.validate({} as never, jwtService.verify<JwtPayload>(accessToken));

      return user?.id ?? null;
    };

    beforeAll(async () => {
      scratch = await ScratchDatabase.create({ createdBy: 'auth/AccessTokenSession.integration.spec' });
      await scratch.assertOwn();

      dataSource = new DataSource({
        ...(scratch.dataSource.options as DataSourceOptions),
        entities: [UserEntity, SessionEntity],
      } as DataSourceOptions);
      await dataSource.initialize();

      jwtService = new JwtService({ secret: 'access-token-session-test', signOptions: { expiresIn: '5m' } });
      authService = new AuthService(jwtService, dataSource.getRepository(SessionEntity));

      // Nothing observing UserCreated is under test. No listener may run against this database.
      const userService = new UserService(dataSource.getRepository(UserEntity), {
        send: async () => [],
      } as never);
      strategy = new JwtStrategy(userService, authService);

      userId = (
        await userService.create(
          { userId: SYSTEM_USER },
          { name: 'owner', email: 'owner@example.com', password: 'irrelevant-1' },
        )
      ).id;
      otherUserId = (
        await userService.create(
          { userId: SYSTEM_USER },
          { name: 'member', email: 'member@example.com', password: 'irrelevant-2' },
        )
      ).id;
    });

    afterEach(async () => {
      // The guard first: this empties ci.sessions, only ever acceptable in a database this run made.
      await scratch.assertOwn();
      await dataSource.query('DELETE FROM ci.sessions');
    });

    afterAll(async () => {
      if (dataSource?.isInitialized) {
        await dataSource.destroy();
      }

      await scratch?.drop();
    });

    it('ends the other browser at once when the password changes, and keeps the one that changed it', async () => {
      const changing = await signIn();
      const other = await signIn();
      expect(await bearer(other.accessToken)).toBe(userId);

      // What PATCH /account/password does after the new password is saved.
      await authService.invalidateOtherSessions(userId, changing.sessionToken);

      expect(await bearer(other.accessToken)).toBeNull();
      expect(await bearer(changing.accessToken)).toBe(userId);
    });

    it('ends the access token of a browser that signs out', async () => {
      const browser = await signIn();

      await expect(authService.invalidateSession(userId, browser.sessionToken)).resolves.toBe(true);

      expect(await bearer(browser.accessToken)).toBeNull();
    });

    it('keeps every access token of a session through a refresh', async () => {
      const browser = await signIn();
      await nextSecond();
      const rotated = await authService.rotateSessionToken(userId, browser.sessionToken, BROWSER);
      const refreshed = authService.issueAccessToken(userId, rotated.sessionId);

      expect(await bearer(browser.accessToken)).toBe(userId);
      expect(await bearer(refreshed)).toBe(userId);
    });

    it('refuses a token whose session has run out', async () => {
      const browser = await signIn();
      await dataSource.query(
        `UPDATE ci.sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`,
        [browser.sessionId],
      );

      expect(await bearer(browser.accessToken)).toBeNull();
    });

    it("refuses a token that names another account's session", async () => {
      const theirs = await signIn(otherUserId);

      expect(await bearer(authService.issueAccessToken(userId, theirs.sessionId))).toBeNull();
      expect(await bearer(theirs.accessToken)).toBe(otherUserId);
    });

    it('takes a token minted with no session until it expires', async () => {
      const browser = await signIn();
      const sessionless = authService.issueAccessToken(userId);

      await authService.invalidateOtherSessions(userId, null);

      expect(await bearer(browser.accessToken)).toBeNull();
      expect(await bearer(sessionless)).toBe(userId);
    });
  },
);
