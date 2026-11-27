alter table public.service_states drop constraint if exists service_states_service_type_check,
  add constraint service_states_service_type_check check (service_type in ('views','reactions','shares','likes','saves','followers','subscribers','story_views'));
