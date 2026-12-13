import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';

import { FeatureService } from '@ci/common/feature';
import { RouteSwitchedOffException } from '@ci/common/filters';

import { GRAPHIQL_HTML } from './graphiql.html';

@Controller()
export class GraphQLController {
  constructor(private readonly features: FeatureService) {}

  /**
   * Serves the GraphiQL IDE. Reachable from the browser at `/api/graphiql`
   * (the reverse proxy strips the `/api` prefix). Kept off `/graphql` so it
   * never collides with the Apollo driver mounted there for GraphQL requests.
   *
   * Gated by the `graphql.ide` flag rather than an auth guard: the page
   * authenticates per request with a pasted API key, so a guard on the HTML
   * would break the "open in a new tab" it exists for. Off in production by
   * default (`config/production.json`); a 404 there, like every other
   * flag-dark route.
   *
   * The content type is set here and not with `@Header`, which Nest applies before the handler
   * runs. A switched-off answer would then start out as HTML. Nest logs a warning when it turns
   * that into the JSON 404, which an address with no route gets without one.
   */
  @Get('graphiql')
  async graphiql(@Res({ passthrough: true }) res: Response): Promise<string> {
    if (!(await this.features.isFeatureEnabled('graphql.ide'))) {
      throw new RouteSwitchedOffException();
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    return GRAPHIQL_HTML;
  }
}
