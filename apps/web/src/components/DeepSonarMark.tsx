import { useId } from "react";

type DeepSonarMarkProps = {
  className?: string;
};

export function DeepSonarMark({ className }: DeepSonarMarkProps) {
  const gradientId = useId();
  const clipId = useId();
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={gradientId} x1="5" y1="6" x2="27" y2="27" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--deep-sonar-mark-start, #1a85ff)" />
          <stop offset="100%" stopColor="var(--deep-sonar-mark-end, #0052b4)" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d="M8.15 16.55C8.15 10.82 12.67 6.3 18.48 6.3c5.62 0 9.95 3.84 10.03 9.05.09 4.54-2.77 8.56-7.16 10.36-4.44 1.82-9.39.68-11.73-2.7-.99-1.43-1.47-3.7-1.47-6.46Z" />
        </clipPath>
      </defs>
      <path
        className="deep-sonar-mark__tail"
        fill={`url(#${gradientId})`}
        d="M10.9 12.25C8.5 11.55 7.05 9.8 5.7 8.35c-.92-.98-2.02-.56-2.05.56-.05 2.04.92 4.16 2.65 5.52 1.02.8 2.2 1.2 3.4 1.23-1.28 1.22-2.72 1.7-4.16 1.51-1.28-.17-1.86.9-1.08 1.82 1.42 1.66 3.6 2.28 5.76 1.69 2.45-.67 4.33-2.47 5.12-4.72-1.79-.74-3.28-1.95-4.44-3.71Z"
      />
      <path
        className="deep-sonar-mark__body"
        fill={`url(#${gradientId})`}
        d="M8.15 16.55C8.15 10.82 12.67 6.3 18.48 6.3c5.62 0 9.95 3.84 10.03 9.05.09 4.54-2.77 8.56-7.16 10.36-4.44 1.82-9.39.68-11.73-2.7-.99-1.43-1.47-3.7-1.47-6.46Z"
      />
      <path
        className="deep-sonar-mark__fin deep-sonar-mark__fin--left"
        fill={`url(#${gradientId})`}
        d="M14.55 21.48c-2.81 1.71-4.45 3.46-4.48 4.91-.02 1.12 1.12 1.48 2.34 1.12 2.28-.68 4.12-2.58 5.34-5.38-1.06-.17-2.12-.39-3.2-.65Z"
      />
      <path
        className="deep-sonar-mark__fin deep-sonar-mark__fin--right"
        fill={`url(#${gradientId})`}
        d="M21.63 22.68c2.54.69 4.4 2.1 5.24 3.65.48.9-.27 1.6-1.38 1.48-2.38-.27-4.53-1.75-6.24-4.29.76-.36 1.55-.64 2.38-.84Z"
      />
      <path
        className="deep-sonar-mark__belly"
        d="M16.35 18.35c2.06-2.36 4.88-3.39 8.13-2.59 1.59.39 2.99.2 4.12-.37-.72 3.2-2.54 5.8-5.25 7.26-2.95 1.59-6.33 1.55-9.1-.06 1-.97 1.7-2.38 2.1-4.24Z"
      />
      <path
        className="deep-sonar-mark__pulse"
        clipPath={`url(#${clipId})`}
        d="M26.05 8.25c.72 1.02.17 2.1-.98 2.12-1.41.03-2.05.91-2.65 1.92-.93 1.57-1.42 3.47-2.25 4.75-.67 1.03-1.44 1.43-2.25.97-.98-.55-1.48-1.73-2.5-2.01-1.31-.36-2.78.28-4.31 1.06"
      />
      <path
        className="deep-sonar-mark__eye"
        d="M21.47 11.62c.69-.68 1.77-.72 2.5-.1.61.52.7 1.36.2 1.9-.61.66-1.67.73-2.42.15-.7-.54-.82-1.39-.28-1.95Z"
      />
      <circle className="deep-sonar-mark__pupil" cx="22.65" cy="12.9" r=".62" />
      <path
        className="deep-sonar-mark__smile"
        d="M23.05 17.3c.79.75 1.73 1.13 2.8 1.13 1.07 0 2.01-.38 2.8-1.13"
      />
    </svg>
  );
}
