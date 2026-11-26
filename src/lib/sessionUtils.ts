import { getQuestionsForQuiz } from "@/lib/quizUtils";

export type SessionStatus = "waiting" | "in_progress" | "completed";

export interface Session {
  id: string;
  session_code: string;
  host_name: string;
  status: SessionStatus;
  grade: string;
  subject: string;
  chapter_id: string;
  difficulty: string;
  current_question_index: number;
  created_at: string;
}

export interface Participant {
  id: string;
  session_id: string;
  player_name: string;
  score: number;
  is_host: boolean;
  joined_at: string;
}

interface SessionAnswer {
  id: string;
  session_id: string;
  participant_id: string;
  question_index: number;
  selected_answer: string;
  is_correct: boolean;
  answered_at: string;
}

const SESSIONS_KEY = "quiz_sessions";
const PARTICIPANTS_KEY = "session_participants";
const ANSWERS_KEY = "session_answers";
const roomsUrl = process.env.NEXT_PUBLIC_CLOUDFLARE_ROOMS_URL?.trim().replace(/\/$/, "");
export const isCloudflareRoomsConfigured = Boolean(roomsUrl);

export const generateSessionCode = (): string => {
  const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (byte) => characters[byte % characters.length]).join("");
};

const generateId = () =>
  globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const getSessions = (): Session[] => JSON.parse(localStorage.getItem(SESSIONS_KEY) ?? "[]");
const saveSessions = (sessions: Session[]) => localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
const getParticipants = (): Participant[] => JSON.parse(localStorage.getItem(PARTICIPANTS_KEY) ?? "[]");
const saveParticipants = (participants: Participant[]) => localStorage.setItem(PARTICIPANTS_KEY, JSON.stringify(participants));
const getAnswers = (): SessionAnswer[] => JSON.parse(localStorage.getItem(ANSWERS_KEY) ?? "[]");
const saveAnswers = (answers: SessionAnswer[]) => localStorage.setItem(ANSWERS_KEY, JSON.stringify(answers));

const roomRequest = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  if (!roomsUrl) throw new Error("Live exam rooms are not configured.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  let response: Response;
  try {
    response = await fetch(`${roomsUrl}/api/rooms${path}`, {
      ...init,
      signal: init?.signal ?? controller.signal,
      headers: { "content-type": "application/json", ...init?.headers },
    });
  } catch {
    if (controller.signal.aborted) throw new Error("The room service took too long to respond. Check your connection and try again.");
    throw new Error("Could not reach the live exam room. Check your connection and try again.");
  } finally {
    clearTimeout(timeout);
  }

  const result = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) {
    const error = new Error(result.error ?? "Could not connect to the exam room.") as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return result as T;
};

export const createSession = async (
  hostName: string,
  grade: string,
  subject: string,
  chapterId: string,
  difficulty: string,
) => {
  if (roomsUrl) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const sessionCode = generateSessionCode();
      const answerKeys = getQuestionsForQuiz(Number(grade), subject, chapterId, difficulty, sessionCode)
        .slice(0, 10)
        .map(({ question, correctAnswer }) => ({ question, correctAnswer }));
      if (answerKeys.length === 0 || answerKeys.some((item) => !item.question || !item.correctAnswer)) {
        throw new Error("There are no complete questions for this grade, subject, and difficulty. Choose another setup.");
      }

      try {
        return await roomRequest<{ session: Session; participant: Participant }>("", {
          method: "POST",
          body: JSON.stringify({ hostName, grade, subject, chapterId, difficulty, sessionCode, answerKeys }),
        });
      } catch (error) {
        if ((error as Error & { status?: number }).status !== 409) throw error;
      }
    }
    throw new Error("Could not reserve a room code. Please try again.");
  }

  const sessionId = generateId();
  const session: Session = {
    id: sessionId,
    session_code: generateSessionCode(),
    host_name: hostName,
    status: "waiting",
    grade,
    subject,
    chapter_id: chapterId,
    difficulty,
    current_question_index: 0,
    created_at: new Date().toISOString(),
  };
  const sessions = getSessions();
  sessions.push(session);
  saveSessions(sessions);

  const participant: Participant = {
    id: generateId(), session_id: sessionId, player_name: hostName, score: 0, is_host: true, joined_at: new Date().toISOString(),
  };
  saveParticipants([...getParticipants(), participant]);
  return { session, participant };
};

export const joinSession = async (sessionCode: string, playerName: string) => {
  const code = sessionCode.trim().toUpperCase();
  if (roomsUrl) {
    return roomRequest<{ session: Session; participant: Participant }>(`/${code}/join`, {
      method: "POST", body: JSON.stringify({ playerName }),
    });
  }

  const session = getSessions().find((item) => item.session_code === code && item.status === "waiting");
  if (!session) throw new Error("Session not found or already started.");
  const participant: Participant = {
    id: generateId(), session_id: session.id, player_name: playerName, score: 0, is_host: false, joined_at: new Date().toISOString(),
  };
  saveParticipants([...getParticipants(), participant]);
  return { session, participant };
};

export const getSession = async (sessionCode: string): Promise<Session | null> => {
  const code = sessionCode.trim().toUpperCase();
  if (roomsUrl) {
    const result = await roomRequest<{ session: Session | null }>(`/${code}`);
    return result.session;
  }
  return getSessions().find((session) => session.session_code === code) ?? null;
};

export const getSessionParticipants = async (sessionCode: string): Promise<Participant[]> => {
  const code = sessionCode.trim().toUpperCase();
  if (roomsUrl) {
    const result = await roomRequest<{ participants: Participant[] }>(`/${code}`);
    return result.participants;
  }
  const session = getSessions().find((item) => item.session_code === code || item.id === sessionCode);
  return getParticipants()
    .filter((participant) => participant.session_id === session?.id)
    .sort((left, right) => right.score - left.score);
};

const updateSession = async (sessionCode: string, action: string, participantId: string, payload: object = {}) => {
  await roomRequest(`/${sessionCode.trim().toUpperCase()}/${action}`, {
    method: "POST", body: JSON.stringify({ participantId, ...payload }),
  });
};

export const startSession = async (sessionCode: string, participantId: string) => {
  if (roomsUrl) return updateSession(sessionCode, "start", participantId);
  const sessions = getSessions();
  const session = sessions.find((item) => item.session_code === sessionCode.toUpperCase());
  if (session) { session.status = "in_progress"; session.current_question_index = 0; saveSessions(sessions); }
};

export const nextQuestion = async (sessionCode: string, participantId: string, currentIndex: number) => {
  if (roomsUrl) return updateSession(sessionCode, "next", participantId, { currentIndex });
  const sessions = getSessions();
  const session = sessions.find((item) => item.session_code === sessionCode.toUpperCase());
  if (session) { session.current_question_index = currentIndex + 1; saveSessions(sessions); }
};

export const endSession = async (sessionCode: string, participantId: string) => {
  if (roomsUrl) return updateSession(sessionCode, "end", participantId);
  const sessions = getSessions();
  const session = sessions.find((item) => item.session_code === sessionCode.toUpperCase());
  if (session) { session.status = "completed"; saveSessions(sessions); }
};

export const submitAnswer = async (
  sessionCode: string,
  participantId: string,
  questionIndex: number,
  questionText: string,
  selectedAnswer: string,
  isCorrect: boolean,
) => {
  if (roomsUrl) {
    return roomRequest(`/${sessionCode.trim().toUpperCase()}/answers`, {
      method: "POST", body: JSON.stringify({ participantId, questionIndex, questionText, selectedAnswer }),
    });
  }

  const session = getSessions().find((item) => item.session_code === sessionCode.toUpperCase());
  if (!session) return;
  const answers = getAnswers();
  if (answers.some((answer) => answer.participant_id === participantId && answer.question_index === questionIndex)) return;
  answers.push({
    id: generateId(), session_id: session.id, participant_id: participantId,
    question_index: questionIndex, selected_answer: selectedAnswer, is_correct: isCorrect, answered_at: new Date().toISOString(),
  });
  saveAnswers(answers);
  if (isCorrect) {
    const participants = getParticipants();
    const participant = participants.find((item) => item.id === participantId);
    if (participant) { participant.score += 10; saveParticipants(participants); }
  }
};
