import type { ComponentProps } from 'react';

import type { Meta, StoryObj } from '@storybook/react';

import { UserMessage } from './UserMessage';

type Props = ComponentProps<typeof UserMessage>;

const meta: Meta<Props> = {
  component: UserMessage,
  parameters: {
    layout: 'centered',
  },
  args: {},
  decorators: [
    (Story) => (
      <div className="flex flex-col w-200 border p-4">
        <Story />
      </div>
    ),
  ],
};

export default meta;

type Story = StoryObj<Props>;

export const Default: Story = {
  args: {
    content:
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n\nSed dignissim at nibh eget viverra.\n\nFusce sed mi risus. Nullam ut sem sit amet turpis lacinia laoreet non non erat. Suspendisse viverra, magna accursus volutpat, tellus ipsum finibus eros, a commodo purus erat a neque. Etiam eget egestas orci.',
  },
};

export const Formatted: Story = {
  args: {
    content:
      'Which restaurant did I like **best** in Lisbon?\n\n- near [the hotel](https://example.com)\n- not `Time Out Market`\n\n> The one with the tiles',
    createdAt: '2026-01-15T10:00:00Z',
  },
};
