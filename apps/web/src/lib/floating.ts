/*
 * The floating surfaces. What floats over the conversation is
 * translucent and blurred, so what scrolls under it is softened instead of matching its color.
 */

/** The thick blur: white at 76% / rgb(56 56 56) at 80%, 36px backdrop blur. */
export const FLOATING_FILL = 'bg-white/76 backdrop-blur-[36px] dark:bg-[rgb(56_56_56/80%)]';

/** The soft shadow: the name pill, the composer, the "N messages" pill. */
export const SOFT_SHADOW = 'shadow-[0_2px_8px_rgb(17_17_18/8%),0_2px_16px_rgb(17_17_18/4%)]';

/**
 * A floating button (Call, Desktop): the fill and a wide shadow. Hovered, the fill stays and white at 2.4% lies over
 * it (its ::after), in both modes.
 */
export const FLOATING_CONTROL = `${FLOATING_FILL} relative shadow-[0_8px_40px_rgb(0_0_0/12%)] hover:bg-white/76 dark:hover:bg-[rgb(56_56_56/80%)] after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] hover:after:bg-white/[2.4%]`;
