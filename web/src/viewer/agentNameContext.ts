// The open review's agent name (../agentName.ts), for everything that says who the agent is.
import { createContext, useContext } from 'react';

export const AgentNameContext = createContext<string | undefined>(undefined);

export const useAgentName = (): string | undefined => useContext(AgentNameContext);
