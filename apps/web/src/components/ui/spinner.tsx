import { cn } from "cn"
import { Loader2Icon } from "lucide-react"

import { t } from "@/lib/i18n.ts"

// Project change: the label goes through t() so it reads in the page language.
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon data-slot="spinner" role="status" aria-label={t("Loading")} className={cn("size-4 animate-spin", className)} {...props} />
  )
}

export { Spinner }
