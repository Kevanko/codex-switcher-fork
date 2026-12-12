import { useId, useRef, useState, type CSSProperties, type ElementType } from "react";
import {
  Anchor, Bot, Briefcase, Cat, Code2, Coffee, Cpu, Flame, Gamepad2, Ghost,
  Heart, Leaf, Music, Palette, Rocket, Shield, Star, RotateCcw, Check, Moon, Sun, Cloud, Diamond, Zap, Terminal, BookOpen, Mountain,
} from "lucide-react";
import {
  colorHex, validMark,
  LOOK_COLORS,
  LOOK_ICONS,
  type AccountLook,
  type LookIconId,
} from "../lib/accountLooks";

const LOOK_ICON_MAP: Record<LookIconId, ElementType> = {
  star: Star, heart: Heart, flame: Flame, rocket: Rocket,
  shield: Shield, bot: Bot, cat: Cat, ghost: Ghost,
  coffee: Coffee, code: Code2, cpu: Cpu, music: Music,
  leaf: Leaf, anchor: Anchor, gamepad: Gamepad2, briefcase: Briefcase,
  moon: Moon, sun: Sun, cloud: Cloud, diamond: Diamond, bolt: Zap, terminal: Terminal, book: BookOpen, mountain: Mountain,
};

const labels: Record<LookIconId, string> = {
  star: "Звезда", heart: "Сердце", flame: "Огонь", rocket: "Ракета",
  shield: "Щит", bot: "Робот", cat: "Кот", ghost: "Привидение",
  coffee: "Кофе", code: "Код", cpu: "Процессор", music: "Музыка",
  leaf: "Лист", anchor: "Якорь", gamepad: "Геймпад", briefcase: "Портфель",
  moon: "Луна", sun: "Солнце", cloud: "Облако", diamond: "Ромб",
  bolt: "Молния", terminal: "Терминал", book: "Книга", mountain: "Горы",
};
const colors = ["Янтарный", "Оранжевый", "Розовый", "Фиолетовый", "Синий", "Голубой", "Зелёный", "Серый"];

type Props = { look?: AccountLook; ru: boolean; onChange: (look: AccountLook) => void };

export function lookStyle(look?: AccountLook): CSSProperties | undefined {
  const tint = colorHex(look?.color);
  return tint ? { "--tint": tint } as CSSProperties : undefined;
}

function Glyph({ look, size }: { look?: AccountLook; size: number }) {
  if (look?.mark) return <span className="look-mark">{look.mark}</span>;
  const Icon = look?.icon ? LOOK_ICON_MAP[look.icon] : Palette;
  return <Icon size={size} aria-hidden="true" />;
}

export function ProfileMark({ look }: { look?: AccountLook }) {
  if (!look?.icon && !look?.mark) return null;
  return <span className="look-tile" aria-hidden="true"><Glyph look={look} size={18} /></span>;
}

// Native popover keeps the picker above scrolling cards and dismisses on Esc.
export function LookButton(props: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const title = props.ru ? "Цвет и значок" : "Color and icon";
  return <>
    <button type="button" className="look-trigger" ref={trigger} popoverTarget={id}
      title={title} aria-label={title}><Glyph look={props.look} size={20} /></button>
    <div id={id} popover="auto" className="look-popover" onToggle={event => {
      const el = event.currentTarget;
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect || !el.matches(":popover-open")) return;
      el.style.left = Math.max(8, Math.min(rect.left, innerWidth - el.offsetWidth - 8)) + "px";
      el.style.top = Math.max(8, Math.min(rect.bottom + 6, innerHeight - el.offsetHeight - 8)) + "px";
    }}>
      <LookPicker {...props} />
    </div>
  </>;
}

export function LookPicker({ look, ru, onChange }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const hex = colorHex(look?.color);
  const title = ru ? "Цвет и значок" : "Color and icon";
  const markTitle = ru ? "Эмодзи или 1–2 буквы" : "Emoji or 1–2 letters";
  return <div className="look-picker" role="group" aria-label={title} style={lookStyle(look)}>
    <div className="look-heading">
      <span>{title}</span>
      <button type="button" disabled={!look?.color && !look?.icon && !look?.mark && !draft}
        onClick={() => { setDraft(null); onChange({}); }}>
        <RotateCcw size={12} />{ru ? "Сбросить" : "Reset"}
      </button>
    </div>
    <div className="ctx-swatches">
      {LOOK_COLORS.map((item, index) => {
        const picked = hex?.toLowerCase() === item.hex;
        const label = ru ? colors[index] : item.id;
        return <button key={item.id} type="button" className="ctx-swatch" aria-pressed={picked}
          style={{ background: item.hex }} title={label} aria-label={label}
          onClick={() => onChange({ ...look, color: picked ? undefined : item.id })}>
          {picked && <Check size={14} strokeWidth={3} />}
        </button>;
      })}
    </div>
    <div className="look-custom">
      <label title={ru ? "Свой цвет" : "Custom color"}>
        <input type="color" aria-label={ru ? "Свой цвет" : "Custom color"} value={hex ?? "#5b8def"}
          onChange={e => onChange({ ...look, color: e.target.value as `#${string}` })} />
        {hex?.toUpperCase() ?? (ru ? "Свой цвет" : "Custom")}
      </label>
      <input type="text" maxLength={32} placeholder={markTitle} aria-label={markTitle}
        value={draft ?? look?.mark ?? ""} aria-invalid={!!draft && !validMark(draft)}
        onBlur={() => setDraft(null)}
        onChange={e => {
          const value = e.target.value;
          setDraft(value);
          if (!value || validMark(value)) onChange({ ...look, icon: undefined, mark: value || undefined });
        }} />
    </div>
    <div className="ctx-glyphs">
      {LOOK_ICONS.map(id => {
        const label = ru ? labels[id] : id;
        return <button type="button" key={id} title={label} aria-label={label}
          aria-pressed={look?.icon === id} className="ctx-glyph"
          onClick={() => onChange({ ...look, mark: undefined, icon: look?.icon === id ? undefined : id })}>
          <Glyph look={{icon: id}} size={16} />
        </button>;
      })}
    </div>
  </div>;
}
