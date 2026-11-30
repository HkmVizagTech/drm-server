// One icon set: Phosphor, rounded outline icons with a solid twin - the closest open set to the iPhone's own
// symbols, which are not licensed for use outside Apple's platforms.
//
// Every icon in the product goes through <Icon name="..."/>, so the whole look can change here and nowhere
// else. Names are DRM's own (what the icon means on screen), mapped to the glyph that draws it - a screen asks
// for "rupee", not for a particular drawing. Pass weight="fill" for the solid version: the selected tab, a
// chosen outcome. Stroke weight is fixed so no call site can drift.
//
// An icon in this product always sits beside a label or inside a button with an aria-label, never alone
// carrying meaning, so it is aria-hidden.

import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowsClockwise, ArrowSquareOut, ArrowUp, Bell, CalendarBlank, Camera, CaretDown,
  CaretLeft, CaretRight, CaretUp, ChartBar, ChatCircleText, Check, CheckCircle, Clock, Copy, CurrencyInr, Crosshair,
  DotsThree, DownloadSimple, Envelope, Eye, Faders, File, FileText, GearSix, Heart, Hourglass, House, Image, Info,
  LinkSimple, List, ListBullets, MagnifyingGlass, MapPin, Microphone, Package, Path, Pause, PencilSimple, Phone,
  PhoneIncoming, PhoneOutgoing, PhoneX, Play, Plus, Power, Prohibit, QrCode, Question, Receipt, ShieldCheck, SignOut,
  Sparkle, Star, Table, Tag, Target, ThumbsDown, Trash, TrendUp, Tray, UploadSimple, User, UserPlus, Users, Warning,
  WifiSlash, X, XCircle,
} from "@phosphor-icons/react";
import type { SVGProps } from "react";

export type IconName =
  | "search" | "plus" | "download" | "upload" | "refresh" | "filter" | "settings"
  | "chevronDown" | "chevronUp" | "chevronLeft" | "chevronRight"
  | "arrowRight" | "arrowLeft" | "arrowUp" | "arrowDown" | "externalLink"
  | "check" | "checkCircle" | "x" | "xCircle" | "alert" | "info" | "help"
  | "phone" | "phoneOutgoing" | "message" | "mail" | "bell" | "calendar" | "clock"
  | "user" | "users" | "userPlus" | "logout" | "menu" | "more"
  | "edit" | "trash" | "copy" | "file" | "camera" | "image" | "fileText" | "sheet" | "receipt"
  | "qr" | "rupee" | "chart" | "home" | "list" | "inbox" | "link" | "tag"
  | "star" | "sparkle" | "shield" | "box" | "target" | "trendUp" | "eye"
  | "mic" | "play" | "pause" | "phoneIncoming" | "phoneMissed"
  | "mapPin" | "route" | "locate"
  | "heart" | "thumbsDown" | "phoneX" | "prohibit" | "hourglass" | "power" | "wifiSlash";


const GLYPHS: Record<IconName, PhosphorIcon> = {
  search: MagnifyingGlass, plus: Plus, download: DownloadSimple, upload: UploadSimple, refresh: ArrowsClockwise, filter: Faders, settings: GearSix,
  chevronDown: CaretDown, chevronUp: CaretUp, chevronLeft: CaretLeft, chevronRight: CaretRight,
  arrowRight: ArrowRight, arrowLeft: ArrowLeft, arrowUp: ArrowUp, arrowDown: ArrowDown, externalLink: ArrowSquareOut,
  check: Check, checkCircle: CheckCircle, x: X, xCircle: XCircle, alert: Warning, info: Info, help: Question,
  phone: Phone, phoneOutgoing: PhoneOutgoing, message: ChatCircleText, mail: Envelope, bell: Bell, calendar: CalendarBlank, clock: Clock,
  user: User, users: Users, userPlus: UserPlus, logout: SignOut, menu: List, more: DotsThree,
  edit: PencilSimple, trash: Trash, copy: Copy, file: File, camera: Camera, image: Image, fileText: FileText, sheet: Table, receipt: Receipt,
  qr: QrCode, rupee: CurrencyInr, chart: ChartBar, home: House, list: ListBullets, inbox: Tray, link: LinkSimple, tag: Tag,
  star: Star, sparkle: Sparkle, shield: ShieldCheck, box: Package, target: Target, trendUp: TrendUp, eye: Eye,
  mic: Microphone, play: Play, pause: Pause, phoneIncoming: PhoneIncoming, phoneMissed: PhoneX,
  mapPin: MapPin, route: Path, locate: Crosshair,
  heart: Heart, thumbsDown: ThumbsDown, phoneX: PhoneX, prohibit: Prohibit, hourglass: Hourglass, power: Power, wifiSlash: WifiSlash,
};

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name" | "ref"> {
  name: IconName;
  /** Pixel size for both dimensions. 16 inside buttons, 18-20 standalone. */
  size?: number;
  /** "fill" for the solid twin: the selected tab, a chosen answer. */
  weight?: "regular" | "fill" | "bold";
}

export function Icon({ name, size = 16, weight = "regular", className = "", ...rest }: IconProps) {
  const Glyph = GLYPHS[name];
  return <Glyph size={size} weight={weight} aria-hidden focusable="false" className={`flex-none ${className}`} {...(rest as object)} />;
}

/**
 * The busy indicator.
 *
 * Separate from Icon because it is a circle with a gap rather than a path, and
 * because it is the one "icon" that must never be aria-hidden when it stands
 * alone - a screen reader user waiting on a save needs to be told something is
 * happening.
 */
export function Spinner({
  size = 16,
  className = "",
  label,
}: {
  size?: number;
  className?: string;
  /** Announced when the spinner is the only thing on screen saying "wait". */
  label?: string;
}) {
  return (
    <span
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-flex flex-none ${className}`}
    >
      <svg viewBox="0 0 24 24" width={size} height={size} fill="none" className="spin">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.5" />
        <path
          d="M21 12a9 9 0 0 0-9-9"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
