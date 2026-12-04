ALTER TABLE "renewal_events" DROP CONSTRAINT "renewal_events_kind_check";--> statement-breakpoint
ALTER TABLE "renewal_events" ADD CONSTRAINT "renewal_events_kind_check" CHECK ("renewal_events"."kind" IN ('card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered', 'resend', 'decision', 'acknowledged', 'execution'));
