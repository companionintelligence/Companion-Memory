import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';

import { DesktopAppService } from '../../services/DesktopAppService';
import { OllamaController } from '../OllamaController';

/**
 * `GET /llm/desktop-app/proof`: how Memory Desktop tells its own Memory from another program on the
 * same port, before it sends the signed-in device's key (frontend/apps/desktop/src-tauri/src/device_key.rs).
 */
describe('OllamaController desktop proof', () => {
  const original = config.desktopApp.proofKey;
  const KEY = '5ca1ab1e'.repeat(8);

  afterEach(() => {
    config.desktopApp.proofKey = original;
  });

  async function get(query: string) {
    const module = await Test.createTestingModule({ controllers: [OllamaController] })
      .useMocker((token) => {
        if (token === DesktopAppService) {
          return new DesktopAppService({} as never);
        }

        return token === LoggerService ? { setContext: () => undefined } : {};
      })
      .compile();
    const app = module.createNestApplication({ logger: false });
    await app.init();

    try {
      return await request(app.getHttpServer()).get(`/llm/desktop-app/proof${query}`);
    } finally {
      await app.close();
    }
  }

  it('answers a challenge without a sign-in, with the value the app checks for', async () => {
    config.desktopApp.proofKey = KEY;

    const response = await get(`?challenge=${'c'.repeat(64)}`);

    expect(response.status).toBe(200);
    // device_key.rs, reads_the_proof_the_api_makes, pins the same value.
    expect(response.body).toEqual({
      proof: '46f01adec875a71a2b47a2383e1a853ebde4f5eeaf90a69c42d9d67f734b2bab',
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(response.body)).not.toContain(KEY);
  });

  it.each([
    '',
    '?challenge=',
    '?challenge=abc',
    `?challenge=${'C'.repeat(64)}`,
    `?challenge=${'c'.repeat(65)}`,
  ])('signs nothing but a challenge (%s)', async (query) => {
    config.desktopApp.proofKey = KEY;

    expect((await get(query)).status).toBe(400);
  });

  it('is not there without a key, on every install but Desktop', () => {
    config.desktopApp.proofKey = '';
    const service = new DesktopAppService({} as never);
    const controller = Object.create(OllamaController.prototype) as OllamaController;
    Object.assign(controller, { desktopAppService: service });

    expect(() => controller.proveToDesktopApp({ challenge: 'c'.repeat(64) })).toThrow(NotFoundException);
  });

  it('leaves the status route beside it behind a sign-in', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, OllamaController.prototype.desktopAppStatus) as unknown[],
    ).toHaveLength(1);
  });
});
