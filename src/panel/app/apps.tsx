import type { JSX } from "@solidjs/web";
import type { Page } from "../window-list.ts";
import { BookmarksView } from "./bookmarks.tsx";
import { FollowersView } from "./followers.tsx";
import { NewsView } from "./info.tsx";
import { NotesView } from "./notes.tsx";
import { ProjectsView } from "./projects.tsx";
import { ScrumView } from "./scrum.tsx";
import { StorybookView } from "./storybook.tsx";
import { TodoView } from "./todo.tsx";

/**
 * The panel's own screens, each a window of the canvas (work.tsx): its address opens it, the user takes it out beside any
 * conversation (from the dock or by name), and a channel that declared one as its widget has it out from the start. view draws what is in the window; its name and
 * frame are the window's. What the user has open in one (a mail, a passage of a note) goes with their next message by
 * setBookmarkTopic or setTodoTopic, which the view takes back when it goes.
 */
export const PAGES: readonly { path: string; label: string; widget: Page; icon: string; view: () => JSX.Element }[] = [
  { path: "/todo", label: "할 일", widget: "todo", icon: "M4 6l1.500 1.500L8 5M4 12.500L5.500 14 8 11.500M4 19l1.500 1.500L8 18M12 6.500h8M12 13h8M12 19.500h8", view: () => <TodoView /> },
  { path: "/projects", label: "프로젝트", widget: "projects", icon: "M3 6h6l2 2.500h10V19H3zM3 11.500h18", view: () => <ProjectsView /> },
  { path: "/scrum", label: "스크럼", widget: "scrum", icon: "M4 4h16v16H4zM9.500 4v16M14.500 4v16", view: () => <ScrumView /> },
  { path: "/bookmarks", label: "Inbox", widget: "bookmarks", icon: "M4 13l3-8h10l3 8v6H4zM4 13h5l1.500 3h3L15 13h5", view: () => <BookmarksView /> },
  { path: "/notes", label: "노트", widget: "notes", icon: "M14 3H6v18h12V7zM14 3v4h4M9 12h6M9 16h6", view: () => <NotesView /> },
  { path: "/news", label: "What's New", widget: "news", icon: "M4 10v4h3l8 4V6l-8 4zM18.500 9.500a4 4 0 0 1 0 5", view: () => <NewsView /> },
  { path: "/followers", label: "팔로워", widget: "followers", icon: "M4 6h16v14H4zM4 10.500h16M8.500 3.500v4M15.500 3.500v4M12 12.500v5M9.500 15h5", view: () => <FollowersView /> },
  { path: "/storybook", label: "Storybook", widget: "storybook", icon: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z", view: () => <StorybookView /> },
];
