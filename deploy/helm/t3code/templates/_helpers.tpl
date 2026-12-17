{{- define "t3code.hub" -}}t3-hub{{- end -}}
{{- define "t3code.pg" -}}{{ .Release.Name }}-pg{{- end -}}
{{- define "t3code.secret" -}}
{{- required "secret.existingSecret is required" .Values.secret.existingSecret -}}
{{- end -}}
{{- define "t3code.labels" -}}
app.kubernetes.io/name: t3code
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}
{{- define "t3code.hubSelector" -}}
app.kubernetes.io/name: t3code
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: hub
{{- end -}}
{{- define "t3code.image" -}}
{{ .Values.image.repository }}:{{ required "image.tag is required" .Values.image.tag }}
{{- end -}}
{{- define "t3code.hubEnv" -}}
- {name: HUB_PORT, value: {{ .Values.hub.port | quote }}}
- {name: HUB_PUBLIC_URL, value: {{ .Values.publicURL | quote }}}
- {name: NODE_OPTIONS, value: "--max-old-space-size={{ .Values.hub.maxOldSpaceMiB }}"}
- {name: APNS_BUNDLE_ID, value: {{ .Values.apns.bundleId | quote }}}
- {name: APNS_ENVIRONMENT, value: {{ .Values.apns.environment | quote }}}
- name: DATABASE_URL
  valueFrom: {secretKeyRef: {name: {{ include "t3code.pg" . }}-app, key: uri}}
{{- range $k := list "ALLOWED_EMAILS" "GOOGLE_CLIENT_ID" "GOOGLE_CLIENT_SECRET" "CLOUD_MINT_PRIVATE_KEY" "CLOUD_MINT_PUBLIC_KEY" "APNS_DELIVERY_JOB_SIGNING_SECRET" }}
- name: {{ $k }}
  valueFrom: {secretKeyRef: {name: {{ include "t3code.secret" $ }}, key: {{ $k }}}}
{{- end }}
{{- range $k := list "APNS_TEAM_ID" "APNS_KEY_ID" "APNS_PRIVATE_KEY" }}
- name: {{ $k }}
  valueFrom: {secretKeyRef: {name: {{ include "t3code.secret" $ }}, key: {{ $k }}, optional: true}}
{{- end }}
{{- end -}}
