import type { RequestItem } from '@mose/protocol';
import { CredentialCard } from '@/components/credential-card.tsx';
import { QuestionCard } from '@/components/question-card.tsx';
import { cardBubble, choiceCard, credentialCard } from '@/lib/requests.ts';
import { cn } from '@/lib/utils';

/**
 * A request card by its type. A type this page does not know, or one it cannot read, shows the host's line for it, so
 * a newer host never breaks the chat.
 */
export function RequestCard({ item, conversation }: { item: RequestItem; conversation: string }) {
  const choice = choiceCard(item);
  if (choice) return <QuestionCard item={choice} conversation={conversation} />;
  const credential = credentialCard(item);
  if (credential) return <CredentialCard item={credential} conversation={conversation} />;
  return <div className={cn(cardBubble, 'w-fit max-w-[85%] text-muted-foreground')}>{item.text}</div>;
}
