-- DB の今の形の写し (migration を全部流した後の pg_dump --schema-only --no-owner --no-privileges)。
-- ★ 手で直さない。作り直しは server で npm run schema:dump (server/scripts/schemaDump.mts)。CI の schema-check が食い違いを見る

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';

CREATE FUNCTION public.app_current_is_bot() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT COALESCE((SELECT is_bot FROM users WHERE id = app_current_user()), false) $$;

CREATE FUNCTION public.app_current_role() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT role FROM users WHERE id = app_current_user() $$;

CREATE FUNCTION public.app_current_user() RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid $$;

CREATE FUNCTION public.app_is_announcement_room(p_room uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT COALESCE((SELECT is_announcement FROM rooms WHERE id = p_room), false) $$;

CREATE FUNCTION public.app_keep_sender() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.sender_id IS DISTINCT FROM OLD.sender_id AND app_current_user() IS NOT NULL THEN
    RAISE EXCEPTION 'new row violates row-level security policy: sender_id は変えられません';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.app_my_room_ids() RETURNS uuid[]
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT COALESCE(array_agg(room_id), '{}') FROM room_members WHERE user_id = app_current_user() $$;

CREATE FUNCTION public.app_room_is_mine_and_empty(p_room uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$ SELECT NOT EXISTS (SELECT 1 FROM room_members WHERE room_id = p_room)
           AND EXISTS (SELECT 1 FROM rooms WHERE id = p_room AND created_by = app_current_user()) $$;

CREATE TABLE public.agent_contexts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid NOT NULL,
    room_id uuid NOT NULL,
    session_id text,
    workspace_path text NOT NULL,
    status character varying(20) DEFAULT 'idle'::character varying,
    last_interaction_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT agent_contexts_status_check CHECK (((status)::text = ANY ((ARRAY['idle'::character varying, 'processing'::character varying, 'error'::character varying])::text[])))
);

CREATE TABLE public.deleted_message_contents (
    message_id uuid NOT NULL,
    content text,
    deleted_by uuid,
    deleted_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.dictionary_aliases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    term_id uuid NOT NULL,
    alias text NOT NULL,
    source character varying(16) DEFAULT 'manual'::character varying NOT NULL,
    status character varying(16) DEFAULT 'active'::character varying NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dictionary_aliases_source_check CHECK (((source)::text = ANY ((ARRAY['organon'::character varying, 'manual'::character varying, 'auto'::character varying])::text[]))),
    CONSTRAINT dictionary_aliases_status_check CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'pending'::character varying, 'rejected'::character varying])::text[])))
);

CREATE TABLE public.dictionary_terms (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    term text NOT NULL,
    category character varying(32) DEFAULT 'other'::character varying NOT NULL,
    reading text,
    description text,
    source character varying(16) DEFAULT 'manual'::character varying NOT NULL,
    status character varying(16) DEFAULT 'active'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    seen_at timestamp with time zone,
    CONSTRAINT dictionary_terms_source_check CHECK (((source)::text = ANY ((ARRAY['organon'::character varying, 'manual'::character varying, 'auto'::character varying])::text[]))),
    CONSTRAINT dictionary_terms_status_check CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'rejected'::character varying])::text[])))
);

CREATE TABLE public.heartbeats (
    user_id uuid NOT NULL,
    name text NOT NULL,
    last_seen timestamp with time zone DEFAULT now() NOT NULL,
    info jsonb DEFAULT '{}'::jsonb NOT NULL
);

CREATE TABLE public.line_message_links (
    line_message_id text NOT NULL,
    message_id uuid NOT NULL,
    room_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.link_previews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    url text NOT NULL,
    title text,
    description text,
    image_url text,
    created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.message_edits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    version integer NOT NULL,
    content text NOT NULL,
    edited_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.message_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    file_path text NOT NULL,
    file_name text NOT NULL,
    mime_type character varying(100) NOT NULL,
    file_size bigint NOT NULL,
    width integer,
    height integer,
    thumbnail_path text,
    created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.message_reactions (
    message_id uuid NOT NULL,
    user_id uuid NOT NULL,
    emoji character varying(10) NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.message_tags (
    message_id uuid NOT NULL,
    tag_id uuid NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    is_done boolean DEFAULT false,
    priority integer DEFAULT 0
);

CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    room_id uuid NOT NULL,
    sender_id uuid NOT NULL,
    content text,
    type character varying(20) DEFAULT 'text'::character varying,
    reply_to uuid,
    is_deleted boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    is_edited boolean DEFAULT false,
    is_published boolean DEFAULT false,
    forwarded_from uuid,
    CONSTRAINT messages_type_check CHECK (((type)::text = ANY ((ARRAY['text'::character varying, 'image'::character varying, 'video'::character varying, 'file'::character varying, 'system'::character varying, 'voice'::character varying, 'stamp'::character varying, 'form'::character varying])::text[])))
);

CREATE TABLE public.organon_sync_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ran_at timestamp with time zone DEFAULT now() NOT NULL,
    terms integer NOT NULL,
    aliases integer NOT NULL,
    ttl_path text
);

CREATE TABLE public.portal_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    url text NOT NULL,
    icon text,
    sort_order integer DEFAULT 0,
    is_active boolean DEFAULT true,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    pass boolean DEFAULT false NOT NULL
);

CREATE TABLE public.prompt_pins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    room_id uuid NOT NULL,
    content text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.push_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    endpoint text NOT NULL,
    p256dh_key text NOT NULL,
    auth_key text NOT NULL,
    device_name character varying(100),
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.removed_media (
    file_path text NOT NULL,
    removed_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.room_members (
    room_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role character varying(10) DEFAULT 'member'::character varying,
    nickname character varying(50),
    joined_at timestamp with time zone DEFAULT now(),
    push_muted boolean DEFAULT false NOT NULL,
    hidden_at timestamp with time zone,
    CONSTRAINT room_members_role_check CHECK (((role)::text = ANY ((ARRAY['admin'::character varying, 'member'::character varying])::text[])))
);

CREATE TABLE public.room_read_cursors (
    room_id uuid NOT NULL,
    user_id uuid NOT NULL,
    last_read_message_id uuid,
    last_read_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.rooms (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    type character varying(10) NOT NULL,
    name character varying(100),
    icon_url text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    allow_member_transcription_edit boolean DEFAULT false,
    is_announcement boolean DEFAULT false,
    app_urls jsonb DEFAULT '[]'::jsonb,
    message_edit_policy character varying(10) DEFAULT 'none'::character varying,
    voice_conversation_enabled boolean DEFAULT false,
    voice_conversation_tools jsonb DEFAULT '[]'::jsonb,
    voice_conversation_denied_tools jsonb DEFAULT '[]'::jsonb,
    push_machine_posts boolean DEFAULT false NOT NULL,
    hide_from_monitor boolean DEFAULT false NOT NULL,
    ai_local_only boolean DEFAULT false NOT NULL,
    CONSTRAINT rooms_type_check CHECK (((type)::text = ANY ((ARRAY['direct'::character varying, 'group'::character varying])::text[])))
);

CREATE TABLE public.schema_migrations (
    filename text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.stamp_packs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(50) NOT NULL,
    prompt text,
    created_by uuid,
    thumbnail_path text,
    created_at timestamp with time zone DEFAULT now(),
    last_used_at timestamp with time zone
);

CREATE TABLE public.stamps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pack_id uuid NOT NULL,
    file_path text NOT NULL,
    label character varying(30),
    sort_order integer DEFAULT 0,
    created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    room_id uuid NOT NULL,
    name character varying(50) NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    is_todo boolean DEFAULT false
);

CREATE TABLE public.tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    room_id uuid,
    title text NOT NULL,
    note text,
    section character varying(16) DEFAULT 'do'::character varying NOT NULL,
    status character varying(16) DEFAULT 'open'::character varying NOT NULL,
    source_message_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    ai_suggests_done boolean DEFAULT false NOT NULL,
    created_by uuid,
    done_at timestamp with time zone,
    done_by uuid,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    number integer NOT NULL,
    due_date date,
    held_at timestamp with time zone,
    shared boolean DEFAULT false NOT NULL,
    CONSTRAINT tasks_section_check CHECK (((section)::text = ANY ((ARRAY['decide'::character varying, 'do'::character varying, 'waiting'::character varying, 'later'::character varying, 'held'::character varying])::text[]))),
    CONSTRAINT tasks_status_check CHECK (((status)::text = ANY ((ARRAY['open'::character varying, 'done'::character varying])::text[])))
);

CREATE SEQUENCE public.tasks_number_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.tasks_number_seq OWNED BY public.tasks.number;

CREATE TABLE public.user_stamp_usage (
    user_id uuid NOT NULL,
    pack_id uuid NOT NULL,
    last_used_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    login_id character varying(20) NOT NULL,
    display_name character varying(50) NOT NULL,
    avatar_url text,
    status_message character varying(100),
    password_hash text NOT NULL,
    is_active boolean DEFAULT true,
    last_seen_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    role character varying(10) DEFAULT 'user'::character varying,
    is_bot boolean DEFAULT false,
    notification_sound boolean DEFAULT true NOT NULL,
    must_change_password boolean DEFAULT false NOT NULL,
    is_external_contact boolean DEFAULT false NOT NULL,
    password_changed_at timestamp with time zone,
    CONSTRAINT users_role_check CHECK (((role)::text = ANY ((ARRAY['admin'::character varying, 'user'::character varying, 'guest'::character varying])::text[])))
);

CREATE TABLE public.voice_transcriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    raw_text text,
    formatted_text text,
    status character varying(20) DEFAULT 'pending'::character varying,
    edited_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT voice_transcriptions_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'transcribing'::character varying, 'formatting'::character varying, 'done'::character varying, 'error'::character varying])::text[])))
);

CREATE TABLE public.webhooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    room_id uuid,
    url text NOT NULL,
    secret text,
    events text[] DEFAULT '{message.created}'::text[] NOT NULL,
    is_active boolean DEFAULT true,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now()
);

ALTER TABLE ONLY public.tasks ALTER COLUMN number SET DEFAULT nextval('public.tasks_number_seq'::regclass);

ALTER TABLE ONLY public.agent_contexts
    ADD CONSTRAINT agent_contexts_agent_id_room_id_key UNIQUE (agent_id, room_id);

ALTER TABLE ONLY public.agent_contexts
    ADD CONSTRAINT agent_contexts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.deleted_message_contents
    ADD CONSTRAINT deleted_message_contents_pkey PRIMARY KEY (message_id);

ALTER TABLE ONLY public.dictionary_aliases
    ADD CONSTRAINT dictionary_aliases_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.dictionary_aliases
    ADD CONSTRAINT dictionary_aliases_term_id_alias_key UNIQUE (term_id, alias);

ALTER TABLE ONLY public.dictionary_terms
    ADD CONSTRAINT dictionary_terms_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.dictionary_terms
    ADD CONSTRAINT dictionary_terms_term_key UNIQUE (term);

ALTER TABLE ONLY public.heartbeats
    ADD CONSTRAINT heartbeats_pkey PRIMARY KEY (user_id, name);

ALTER TABLE ONLY public.line_message_links
    ADD CONSTRAINT line_message_links_pkey PRIMARY KEY (line_message_id);

ALTER TABLE ONLY public.link_previews
    ADD CONSTRAINT link_previews_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.message_edits
    ADD CONSTRAINT message_edits_message_id_version_key UNIQUE (message_id, version);

ALTER TABLE ONLY public.message_edits
    ADD CONSTRAINT message_edits_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.message_media
    ADD CONSTRAINT message_media_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_pkey PRIMARY KEY (message_id, user_id, emoji);

ALTER TABLE ONLY public.message_tags
    ADD CONSTRAINT message_tags_pkey PRIMARY KEY (message_id, tag_id);

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.organon_sync_runs
    ADD CONSTRAINT organon_sync_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.portal_links
    ADD CONSTRAINT portal_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.prompt_pins
    ADD CONSTRAINT prompt_pins_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.prompt_pins
    ADD CONSTRAINT prompt_pins_user_id_room_id_content_key UNIQUE (user_id, room_id, content);

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_user_id_endpoint_key UNIQUE (user_id, endpoint);

ALTER TABLE ONLY public.removed_media
    ADD CONSTRAINT removed_media_pkey PRIMARY KEY (file_path);

ALTER TABLE ONLY public.room_members
    ADD CONSTRAINT room_members_pkey PRIMARY KEY (room_id, user_id);

ALTER TABLE ONLY public.room_read_cursors
    ADD CONSTRAINT room_read_cursors_pkey PRIMARY KEY (room_id, user_id);

ALTER TABLE ONLY public.rooms
    ADD CONSTRAINT rooms_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (filename);

ALTER TABLE ONLY public.stamp_packs
    ADD CONSTRAINT stamp_packs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.stamps
    ADD CONSTRAINT stamps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_room_id_name_key UNIQUE (room_id, name);

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.user_stamp_usage
    ADD CONSTRAINT user_stamp_usage_pkey PRIMARY KEY (user_id, pack_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_employee_id_key UNIQUE (login_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.voice_transcriptions
    ADD CONSTRAINT voice_transcriptions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (id);

CREATE INDEX idx_agent_contexts_agent_room ON public.agent_contexts USING btree (agent_id, room_id);

CREATE INDEX idx_deleted_message_contents_deleted_at ON public.deleted_message_contents USING btree (deleted_at DESC);

CREATE INDEX idx_dictionary_aliases_alias ON public.dictionary_aliases USING btree (alias);

CREATE INDEX idx_dictionary_aliases_term ON public.dictionary_aliases USING btree (term_id);

CREATE INDEX idx_line_message_links_message_id ON public.line_message_links USING btree (message_id);

CREATE INDEX idx_link_previews_message ON public.link_previews USING btree (message_id);

CREATE INDEX idx_message_edits_message ON public.message_edits USING btree (message_id, version DESC);

CREATE INDEX idx_message_media_file_path ON public.message_media USING btree (file_path);

CREATE INDEX idx_message_media_message ON public.message_media USING btree (message_id);

CREATE INDEX idx_message_media_thumbnail_path ON public.message_media USING btree (thumbnail_path);

CREATE INDEX idx_message_reactions_message ON public.message_reactions USING btree (message_id);

CREATE INDEX idx_message_tags_message_id ON public.message_tags USING btree (message_id);

CREATE INDEX idx_message_tags_tag_id ON public.message_tags USING btree (tag_id);

CREATE INDEX idx_messages_content_trgm ON public.messages USING gin (content public.gin_trgm_ops);

CREATE INDEX idx_messages_forwarded_from ON public.messages USING btree (forwarded_from) WHERE (forwarded_from IS NOT NULL);

CREATE INDEX idx_messages_reply_to ON public.messages USING btree (reply_to) WHERE (reply_to IS NOT NULL);

CREATE INDEX idx_messages_room_created ON public.messages USING btree (room_id, created_at DESC);

CREATE INDEX idx_organon_sync_runs_ran_at ON public.organon_sync_runs USING btree (ran_at DESC);

CREATE INDEX idx_stamp_packs_created_by ON public.stamp_packs USING btree (created_by);

CREATE INDEX idx_stamps_pack_id ON public.stamps USING btree (pack_id);

CREATE INDEX idx_tags_room_id ON public.tags USING btree (room_id);

CREATE INDEX idx_tasks_owner_status ON public.tasks USING btree (owner_id, status);

CREATE INDEX idx_tasks_shared_room ON public.tasks USING btree (room_id) WHERE shared;

CREATE INDEX idx_voice_trans_formatted_trgm ON public.voice_transcriptions USING gin (formatted_text public.gin_trgm_ops);

CREATE INDEX idx_voice_trans_raw_trgm ON public.voice_transcriptions USING gin (raw_text public.gin_trgm_ops);

CREATE INDEX idx_voice_transcriptions_message ON public.voice_transcriptions USING btree (message_id, version DESC);

CREATE UNIQUE INDEX uq_tasks_number ON public.tasks USING btree (number);

CREATE TRIGGER messages_keep_sender BEFORE UPDATE OF sender_id ON public.messages FOR EACH ROW EXECUTE FUNCTION public.app_keep_sender();

ALTER TABLE ONLY public.agent_contexts
    ADD CONSTRAINT agent_contexts_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.agent_contexts
    ADD CONSTRAINT agent_contexts_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.deleted_message_contents
    ADD CONSTRAINT deleted_message_contents_deleted_by_fkey FOREIGN KEY (deleted_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.deleted_message_contents
    ADD CONSTRAINT deleted_message_contents_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.dictionary_aliases
    ADD CONSTRAINT dictionary_aliases_term_id_fkey FOREIGN KEY (term_id) REFERENCES public.dictionary_terms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.heartbeats
    ADD CONSTRAINT heartbeats_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.line_message_links
    ADD CONSTRAINT line_message_links_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.line_message_links
    ADD CONSTRAINT line_message_links_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.link_previews
    ADD CONSTRAINT link_previews_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_edits
    ADD CONSTRAINT message_edits_edited_by_fkey FOREIGN KEY (edited_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.message_edits
    ADD CONSTRAINT message_edits_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_media
    ADD CONSTRAINT message_media_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_tags
    ADD CONSTRAINT message_tags_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.message_tags
    ADD CONSTRAINT message_tags_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_tags
    ADD CONSTRAINT message_tags_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_reply_to_fkey FOREIGN KEY (reply_to) REFERENCES public.messages(id);

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.portal_links
    ADD CONSTRAINT portal_links_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.prompt_pins
    ADD CONSTRAINT prompt_pins_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.prompt_pins
    ADD CONSTRAINT prompt_pins_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.room_members
    ADD CONSTRAINT room_members_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.room_members
    ADD CONSTRAINT room_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.room_read_cursors
    ADD CONSTRAINT room_read_cursors_last_read_message_id_fkey FOREIGN KEY (last_read_message_id) REFERENCES public.messages(id);

ALTER TABLE ONLY public.room_read_cursors
    ADD CONSTRAINT room_read_cursors_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.room_read_cursors
    ADD CONSTRAINT room_read_cursors_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.rooms
    ADD CONSTRAINT rooms_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.stamp_packs
    ADD CONSTRAINT stamp_packs_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.stamps
    ADD CONSTRAINT stamps_pack_id_fkey FOREIGN KEY (pack_id) REFERENCES public.stamp_packs(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_done_by_fkey FOREIGN KEY (done_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.user_stamp_usage
    ADD CONSTRAINT user_stamp_usage_pack_id_fkey FOREIGN KEY (pack_id) REFERENCES public.stamp_packs(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.user_stamp_usage
    ADD CONSTRAINT user_stamp_usage_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.voice_transcriptions
    ADD CONSTRAINT voice_transcriptions_edited_by_fkey FOREIGN KEY (edited_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.voice_transcriptions
    ADD CONSTRAINT voice_transcriptions_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;

ALTER TABLE public.agent_contexts ENABLE ROW LEVEL SECURITY;

CREATE POLICY agent_contexts_room ON public.agent_contexts USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.deleted_message_contents ENABLE ROW LEVEL SECURITY;

CREATE POLICY dmc_del ON public.deleted_message_contents FOR DELETE USING ((( SELECT public.app_current_role() AS app_current_role) = 'admin'::text));

CREATE POLICY dmc_read ON public.deleted_message_contents FOR SELECT USING ((( SELECT public.app_current_role() AS app_current_role) = 'admin'::text));

CREATE POLICY dmc_upd ON public.deleted_message_contents FOR UPDATE USING ((( SELECT public.app_current_role() AS app_current_role) = 'admin'::text));

ALTER TABLE public.heartbeats ENABLE ROW LEVEL SECURITY;

CREATE POLICY heartbeats_own ON public.heartbeats USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.line_message_links ENABLE ROW LEVEL SECURITY;

CREATE POLICY line_message_links_del ON public.line_message_links FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY line_message_links_ins ON public.line_message_links FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY line_message_links_read ON public.line_message_links FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = line_message_links.message_id))));

CREATE POLICY line_message_links_upd ON public.line_message_links FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.link_previews ENABLE ROW LEVEL SECURITY;

CREATE POLICY link_previews_del ON public.link_previews FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY link_previews_ins ON public.link_previews FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY link_previews_read ON public.link_previews FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = link_previews.message_id))));

CREATE POLICY link_previews_upd ON public.link_previews FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.message_edits ENABLE ROW LEVEL SECURITY;

CREATE POLICY message_edits_del ON public.message_edits FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_edits_ins ON public.message_edits FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_edits_read ON public.message_edits FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = message_edits.message_id))));

CREATE POLICY message_edits_upd ON public.message_edits FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.message_media ENABLE ROW LEVEL SECURITY;

CREATE POLICY message_media_del ON public.message_media FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_media_ins ON public.message_media FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_media_read ON public.message_media FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = message_media.message_id))));

CREATE POLICY message_media_upd ON public.message_media FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.message_reactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY message_reactions_del ON public.message_reactions FOR DELETE USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) AND (message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest))))));

CREATE POLICY message_reactions_ins ON public.message_reactions FOR INSERT WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) AND (message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest))))));

CREATE POLICY message_reactions_read ON public.message_reactions FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = message_reactions.message_id))));

CREATE POLICY message_reactions_upd ON public.message_reactions FOR UPDATE USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) AND (message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) AND (message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest))))));

ALTER TABLE public.message_tags ENABLE ROW LEVEL SECURITY;

CREATE POLICY message_tags_del ON public.message_tags FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_tags_ins ON public.message_tags FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY message_tags_read ON public.message_tags FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = message_tags.message_id))));

CREATE POLICY message_tags_upd ON public.message_tags FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY messages_del ON public.messages FOR DELETE USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY messages_ins ON public.messages FOR INSERT WITH CHECK ((((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) AND (sender_id = ( SELECT public.app_current_user() AS app_current_user))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY messages_read ON public.messages FOR SELECT USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (sender_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text) OR (is_published AND (( SELECT public.app_current_role() AS app_current_role) = ANY (ARRAY['admin'::text, 'user'::text])) AND public.app_is_announcement_room(room_id))));

CREATE POLICY messages_upd ON public.messages FOR UPDATE USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.prompt_pins ENABLE ROW LEVEL SECURITY;

CREATE POLICY prompt_pins_own ON public.prompt_pins USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

CREATE POLICY push_subscriptions_own ON public.push_subscriptions USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.room_members ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_members_del ON public.room_members FOR DELETE USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY room_members_ins ON public.room_members FOR INSERT WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR ((user_id = ( SELECT public.app_current_user() AS app_current_user)) AND (public.app_room_is_mine_and_empty(room_id) OR ( SELECT public.app_current_is_bot() AS app_current_is_bot))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY room_members_read ON public.room_members FOR SELECT USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY room_members_upd ON public.room_members FOR UPDATE USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.room_read_cursors ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;

CREATE POLICY rooms_del ON public.rooms FOR DELETE USING (((id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY rooms_ins ON public.rooms FOR INSERT WITH CHECK (((created_by = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY rooms_read ON public.rooms FOR SELECT USING (((id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (is_announcement AND (( SELECT public.app_current_role() AS app_current_role) = ANY (ARRAY['admin'::text, 'user'::text]))) OR (created_by = ( SELECT public.app_current_user() AS app_current_user)) OR ( SELECT public.app_current_is_bot() AS app_current_is_bot) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY rooms_upd ON public.rooms FOR UPDATE USING (((id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY rrc_read ON public.room_read_cursors FOR SELECT USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY rrc_write ON public.room_read_cursors USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;

CREATE POLICY tags_all ON public.tags USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;

CREATE POLICY tasks_read ON public.tasks FOR SELECT USING (((owner_id = ( SELECT public.app_current_user() AS app_current_user)) OR (shared AND (room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest))) OR ( SELECT public.app_current_is_bot() AS app_current_is_bot) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY tasks_write ON public.tasks USING (((owner_id = ( SELECT public.app_current_user() AS app_current_user)) OR ( SELECT public.app_current_is_bot() AS app_current_is_bot) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((owner_id = ( SELECT public.app_current_user() AS app_current_user)) OR ( SELECT public.app_current_is_bot() AS app_current_is_bot) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.user_stamp_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY user_stamp_usage_own ON public.user_stamp_usage USING (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((user_id = ( SELECT public.app_current_user() AS app_current_user)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.voice_transcriptions ENABLE ROW LEVEL SECURITY;

CREATE POLICY voice_transcriptions_del ON public.voice_transcriptions FOR DELETE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY voice_transcriptions_ins ON public.voice_transcriptions FOR INSERT WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

CREATE POLICY voice_transcriptions_read ON public.voice_transcriptions FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.messages m
  WHERE (m.id = voice_transcriptions.message_id))));

CREATE POLICY voice_transcriptions_upd ON public.voice_transcriptions FOR UPDATE USING (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((message_id IN ( SELECT messages.id
   FROM public.messages
  WHERE (messages.room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)))) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));

ALTER TABLE public.webhooks ENABLE ROW LEVEL SECURITY;

CREATE POLICY webhooks_room ON public.webhooks USING (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text))) WITH CHECK (((room_id IN ( SELECT unnest(public.app_my_room_ids()) AS unnest)) OR (( SELECT public.app_current_role() AS app_current_role) = 'admin'::text)));
