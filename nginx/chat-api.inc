limit_req zone=chat_posts burst=100 nodelay;
limit_req_status 429;

proxy_pass http://$api_upstream;
proxy_http_version 1.1;
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-Proto $upstream_proto;
proxy_set_header Forwarded "";
proxy_set_header Connection "";

proxy_buffering off;
proxy_cache off;
proxy_read_timeout 1h;
proxy_send_timeout 1h;
