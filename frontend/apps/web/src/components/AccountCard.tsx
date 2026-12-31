import type { ReactNode } from 'react';

import { Card, Separator } from '@ci/shadcn';

import { CompanionMark } from '@/components/CompanionMark';

interface AccountCardProps {
  title: string;
  children: ReactNode;
  footer: ReactNode;
}

export function AccountCard({ title, children, footer }: AccountCardProps) {
  return (
    <div className="mx-auto w-full max-w-sm">
      <Card>
        <Card.Header className="flex items-center gap-3">
          <CompanionMark className="size-12 shrink-0" />
          <div className="min-w-0 space-y-1">
            <Card.Description>Companion Memory</Card.Description>
            <h1 className="text-xl font-semibold leading-tight">{title}</h1>
          </div>
        </Card.Header>
        <Card.Content>{children}</Card.Content>
      </Card>
      <div className="mt-2 text-center text-sm">{footer}</div>
    </div>
  );
}

export function AccountDivider() {
  return (
    <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
      <Separator className="flex-1 bg-hairline" />
      Or
      <Separator className="flex-1 bg-hairline" />
    </div>
  );
}
