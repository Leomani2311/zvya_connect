import { Bot, Briefcase, Building2, CalendarClock, ChartNoAxesCombined, CheckSquare, ContactRound, Cpu, Factory, GraduationCap, HeartPulse, IndianRupee, Kanban, LifeBuoy, ListChecks, Megaphone, MessageSquare, Plug, Shapes, ShoppingBag, Target, Truck, UsersRound, UtensilsCrossed, Zap, type LucideIcon } from "lucide-react";

// Icons named in the business catalogue (packages/database/catalog). Unknown names get a neutral shape.
const ICONS: Record<string, LucideIcon> = {
  Bot, Briefcase, Building2, CalendarClock, ChartNoAxesCombined, CheckSquare, ContactRound, Cpu, Factory, GraduationCap, HeartPulse,
  IndianRupee, Kanban, LifeBuoy, ListChecks, Megaphone, MessageSquare, Plug, Shapes, ShoppingBag, Target, Truck, UsersRound, UtensilsCrossed, Zap,
};

export function CatalogIcon({ name, size = 18 }: { name?: string | null; size?: number }) {
  const Icon = (name && ICONS[name]) || Shapes;
  return <Icon size={size} strokeWidth={1.9} aria-hidden="true" />;
}
