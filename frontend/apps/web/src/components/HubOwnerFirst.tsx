import { Button, Card } from '@ci/shadcn';

import { type FirstAccountRefusal, HUB_OWNER_FIRST_COPY } from '@/lib/hubOwnerFirst';

/**
 * Shown in place of the splash, Log In and Sign up while a Memory on a Hub has no account and this
 * person may not make the first one. None of those can work for them until the Hub's owner or an
 * administrator has opened Memory.
 */
export function HubOwnerFirst({ refusal }: { refusal: FirstAccountRefusal }) {
  const copy = HUB_OWNER_FIRST_COPY[refusal];

  return (
    <div className="flex h-lvh w-full items-center justify-center p-6 md:p-10" data-testid="hub-owner-first">
      <Card className="w-full max-w-md rounded-2xl border">
        <Card.Header>
          <Card.Title className="text-center">{copy.title}</Card.Title>
        </Card.Header>
        <Card.Content className="space-y-4 text-center">
          <p className="text-muted-foreground">{copy.body}</p>
          {/* A reload, not a re-check: signing in happens as the page loads. */}
          <Button variant="outline" onClick={() => window.location.reload()}>
            Try again
          </Button>
        </Card.Content>
      </Card>
    </div>
  );
}
