import React from 'react';

export interface ChatMessage {
  role: string;
  content: string;
}

export interface ChatPanelProps {
  messages: ChatMessage[];
}

export const ChatPanel: React.FC<ChatPanelProps> = ({ messages }) => (
  <div className="message-list">
    {messages.map((msg, idx) => (
      <div key={idx} className={`message-row message-${msg.role}`}>
        <div className="message-body">
          <pre className="message-content">{msg.content}</pre>
        </div>
      </div>
    ))}
  </div>
);