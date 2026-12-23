// New goal: no form. A category says in one line how it goes; Start opens the main chat with the first words typed.
import { type GoalCategory, MAIN } from '@mose/protocol';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { SectionHeading } from '@/components/section-heading.tsx';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { usePage } from '@/hooks/use-page.ts';
import { useServices } from '@/lib/connection/context.ts';
import { GOAL_CATEGORIES, goalCategoryLabel, goalPrompt } from '@/lib/goals.ts';
import { t } from '@/lib/i18n.ts';
import { CATEGORY_ICONS } from './goal-style.tsx';

export function CreateGoal() {
  const { session } = useServices();
  const { go } = usePage();

  const start = (category: GoalCategory) => {
    session.setDraft(MAIN, goalPrompt(category));
    session.open(MAIN);
    go('chat');
  };

  return (
    <section aria-label={t('New goal')}>
      <SectionHeading>{t('New goal')}</SectionHeading>
      {/* Categories open at once, without the accordion's height animation. */}
      <Accordion className="**:data-[slot=accordion-content]:animate-none!">
        {GOAL_CATEGORIES.map(category => (
          <CategoryOption key={category} category={category} onStart={() => start(category)} />
        ))}
      </Accordion>
    </section>
  );
}

function CategoryOption({ category, onStart }: { category: GoalCategory; onStart(): void }) {
  const Icon = CATEGORY_ICONS[category];
  const label = goalCategoryLabel(category);
  return (
    // The page's list rows: no dividers, a hover fill instead of an underline, and a chevron that turns.
    <AccordionItem value={category} className="not-last:border-b-0">
      <AccordionTrigger className="items-center gap-3 rounded-xl border-0 px-2 py-2 font-normal hover:bg-accent/60 hover:no-underline **:data-[slot=accordion-trigger-icon]:hidden">
        <Icon className="size-4 text-muted-foreground" />
        <span className="flex-1">{label}</span>
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-aria-expanded/accordion-trigger:rotate-90" />
      </AccordionTrigger>
      <AccordionContent className="pb-0 text-body [&_p:not(:last-child)]:mb-0">
        <div className="mx-2 mb-2 rounded-2xl border bg-card p-4">
          <p className="font-medium">
            {category === 'other' ? t('Set a goal') : t('Set a goal about {category}', { category: label })}
          </p>
          <p className="mt-1 text-muted-foreground text-subheadline leading-relaxed">
            {t(
              'Start in chat to say what you want. The agent asks a few questions, sets up scheduled tasks to check on it, and tracks the progress here.',
            )}
          </p>
          <Button className="mt-3 w-full rounded-full" onClick={onStart}>
            {t('Start')}
            <ArrowRight />
          </Button>
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}
