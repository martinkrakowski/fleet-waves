"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { closeDrawer } from "./drawer";

function NavIcon({ children }: { children: ReactNode }) {
  return (
    <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

const LanesIcon = () => (
  <NavIcon>
    <path d="M4 6h16" />
    <path d="M4 12h10" />
    <path d="M4 18h7" />
  </NavIcon>
);

const ProjectsIcon = () => (
  <NavIcon>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </NavIcon>
);

const ProgressIcon = () => (
  <NavIcon>
    <path d="M4 18h16" />
    <path d="M7 14l4-4 3 3 5-6" />
  </NavIcon>
);

const BoardIcon = () => (
  <NavIcon>
    <path d="M4 5h4v14H4z" />
    <path d="M10 5h4v14h-4z" />
    <path d="M16 5h4v14h-4z" />
  </NavIcon>
);

const AttemptIcon = () => (
  <NavIcon>
    <path d="M8 5v14l11-7z" />
  </NavIcon>
);

const TodoIcon = () => (
  <NavIcon>
    <path d="M4 6l2 2 4-4" />
    <path d="M4 12l2 2 4-4" />
    <path d="M4 18l2 2 4-4" />
  </NavIcon>
);

const QuestionsIcon = () => (
  <NavIcon>
    <path d="M9 9a3 3 0 1 1 4 2.8c-.6.3-1 .8-1 1.5V14" />
    <path d="M12 17.5v.01" />
  </NavIcon>
);

const ConductorIcon = () => (
  <NavIcon>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 8v4l3 2" />
  </NavIcon>
);

const ConsoleIcon = () => (
  <NavIcon>
    <path d="M4 5h16v14H4z" />
    <path d="M7 9l3 3-3 3" />
    <path d="M12 15h5" />
  </NavIcon>
);

const SeatsIcon = () => (
  <NavIcon>
    <path d="M6 4v9a3 3 0 0 0 3 3h9" />
    <path d="M6 16v4" />
    <path d="M18 16v4" />
    <path d="M10 9h8" />
  </NavIcon>
);

const TokensIcon = () => (
  <NavIcon>
    <circle cx="8" cy="12" r="4" />
    <path d="M12 12h9" />
    <path d="M17 12v3" />
    <path d="M20 12v2" />
  </NavIcon>
);

const BriefIcon = () => (
  <NavIcon>
    <path d="M7 3h7l4 4v14H7z" />
    <path d="M14 3v4h4" />
  </NavIcon>
);

const KnowledgeIcon = () => (
  <NavIcon>
    <path d="M12 3a6 6 0 0 1 3.5 10.8V16h-7v-2.2A6 6 0 0 1 12 3z" />
    <path d="M9.5 19h5" />
  </NavIcon>
);

// "sample" marks views that show sample data only; Lanes, Projects, Attempt and Questions read the API when configured.
const VIEWS = [
  {
    href: "/lanes",
    label: "Lanes",
    sample: false,
    icon: <LanesIcon />,
  },
  {
    href: "/projects",
    label: "Projects",
    sample: false,
    icon: <ProjectsIcon />,
  },
  {
    href: "/progress",
    label: "Progress",
    sample: false,
    icon: <ProgressIcon />,
  },
  {
    href: "/board",
    label: "Board",
    sample: false,
    icon: <BoardIcon />,
  },
  {
    href: "/attempt",
    label: "Attempt",
    sample: false,
    icon: <AttemptIcon />,
  },
  {
    href: "/todo",
    label: "To-do",
    sample: false,
    icon: <TodoIcon />,
  },
  {
    href: "/questions",
    label: "Questions",
    sample: false,
    icon: <QuestionsIcon />,
  },
  {
    href: "/conductor",
    label: "Conductor",
    sample: false,
    icon: <ConductorIcon />,
  },
  {
    href: "/console",
    label: "Console",
    sample: false,
    icon: <ConsoleIcon />,
  },
  {
    href: "/seats",
    label: "Seats",
    sample: false,
    icon: <SeatsIcon />,
  },
  {
    href: "/tokens",
    label: "Tokens",
    sample: false,
    icon: <TokensIcon />,
  },
  {
    href: "/brief",
    label: "Brief",
    sample: false,
    icon: <BriefIcon />,
  },
  {
    href: "/knowledge",
    label: "Knowledge",
    sample: true,
    icon: <KnowledgeIcon />,
  },
];

function countSuffix(
  href: string,
  openQuestions: number | null,
  openTodos: number | null,
): string {
  if (href === "/questions") {
    if (openQuestions === null) return "";
    if (openQuestions === 0) return " (none open)";
    return " (" + openQuestions + " open)";
  }
  if (href === "/todo") {
    if (openTodos === null) return "";
    if (openTodos === 0) return " (none to do)";
    return " (" + openTodos + " to do)";
  }
  return "";
}

export function ViewNav({
  openQuestions,
  openTodos,
}: {
  openQuestions: number | null;
  openTodos: number | null;
}) {
  const pathname = usePathname();
  return (
    <div className="sidebar-section">
      <div className="sidebar-label">Views</div>
      <nav className="sidebar-nav" aria-label="Views">
        {VIEWS.map((view) => {
          const name =
            (view.sample ? view.label + " (sample data)" : view.label) +
            countSuffix(view.href, openQuestions, openTodos);
          return (
            <Link
              key={view.href}
              href={view.href}
              onClick={() => closeDrawer(document.body)}
              className="sidebar-link"
              data-tooltip={name}
              aria-label={name}
              aria-current={
                pathname?.startsWith(view.href) ? ("page" as const) : undefined
              }
            >
              {view.icon}
              <span className="sidebar-link-label">
                {view.label}
                {view.sample ? (
                  <span className="sidebar-link-sample">sample</span>
                ) : null}
              </span>
              {view.href === "/questions" &&
              openQuestions !== null &&
              openQuestions > 0 ? (
                <span className="sidebar-badge">{openQuestions}</span>
              ) : null}
              {view.href === "/todo" &&
              openTodos !== null &&
              openTodos > 0 ? (
                <span className="sidebar-badge">{openTodos}</span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}