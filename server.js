
require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const venom = require('venom-bot');
const { createClient } = require('@supabase/supabase-js');
const cors = require('cors');
const fs = require('fs');

// --- Configurações ---
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*", // Ajustar para URL do frontend em produção
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.json());

// --- Supabase ---
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// --- Armazenamento de Sessões Venom em Memória ---
// sessions[sessionKey] = { client: VenomClient, status: string }
const sessions = {};

// --- Middleware de Autenticação (Placeholder) ---
const authMiddleware = async (req, res, next) => {
  // TODO: Validar JWT do cabeçalho Authorization
  // const token = req.headers.authorization?.split(' ')[1];
  // const { data: { user }, error } = await supabase.auth.getUser(token);
  // if (error || !user) return res.status(401).json({ error: 'Unauthorized' });
  // req.user = user;
  next();
};

// --- Funções Auxiliares ---

// Normaliza telefone (remove caracteres e garante 55 + DDD + Numero)
const normalizePhone = (phone) => {
  let p = phone.replace(/\D/g, '');
  if (!p.startsWith('55')) p = '55' + p;
  // Venom usa sufixo @c.us para contatos
  return p.includes('@c.us') ? p : `${p}@c.us`;
};

// Formata telefone para salvar no banco (apenas números)
const cleanPhoneDB = (phone) => {
  return phone.replace('@c.us', '').replace(/\D/g, '');
};

// --- Lógica Venom ---

const startVenomSession = async (sessionKey, hotelId) => {
  console.log(`Iniciando sessão: ${sessionKey}`);
  
  // Atualiza status no banco
  await supabase.from('whatsapp_sessions').upsert({
    id: sessionKey,
    hotel_id: hotelId,
    status: 'STARTING',
    updated_at: new Date()
  });

  try {
    const client = await venom.create(
      sessionKey,
      (base64Qr, asciiQR, attempts, urlCode) => {
        // Callback QR Code
        console.log(`QR Code recebido para ${sessionKey}`);
        
        // Emite via Socket
        io.to(`session:${sessionKey}`).emit('qr', { sessionKey, base64QrImg: base64Qr });
        
        // Atualiza no banco
        supabase.from('whatsapp_sessions').update({
          status: 'QRCODE',
          qrcode: base64Qr,
          updated_at: new Date()
        }).eq('id', sessionKey).then();
      },
      (statusSession, session) => {
        // Callback Status
        console.log(`Status Sessão ${session}: ${statusSession}`);
        
        io.to(`session:${sessionKey}`).emit('status', { sessionKey, status: statusSession });
        
        supabase.from('whatsapp_sessions').update({
          status: statusSession,
          qrcode: null, // Limpa QR se conectou
          updated_at: new Date()
        }).eq('id', sessionKey).then();
      },
      {
        folderNameToken: 'tokens', // Persistência
        headless: 'new', // Modo headless novo do Chrome
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
        ]
      }
    );

    // Sessão iniciada com sucesso
    sessions[sessionKey] = { client, hotelId };
    
    // Configurar listeners de mensagem
    client.onMessage(async (message) => {
      if (message.isGroupMsg) return; // Ignora grupos por enquanto

      const fromPhone = cleanPhoneDB(message.from);
      const text = message.body || (message.type === 'image' ? '[Imagem]' : '[Arquivo]');

      console.log(`Mensagem recebida de ${fromPhone}: ${text}`);

      try {
        // 1. Buscar ou Criar Contato
        let { data: contact } = await supabase
          .from('whatsapp_contacts')
          .select('id')
          .eq('phone', fromPhone)
          .single();

        if (!contact) {
          const { data: newContact, error } = await supabase
            .from('whatsapp_contacts')
            .insert({
              phone: fromPhone,
              name: message.notifyName || message.sender?.name || 'Desconhecido',
              profile_pic_url: message.sender?.profilePicThumbObj?.eurl
            })
            .select()
            .single();
          
          if(error) throw error;
          contact = newContact;

          // Tentar vincular Guest automaticamente pelo telefone
          const { data: guest } = await supabase
            .from('guests')
            .select('id')
            .like('phone', `%${fromPhone.slice(-8)}`) // Tenta match nos ultimos 8 digitos
            .limit(1)
            .single();
            
          if (guest) {
             // Opcional: Atualizar guest com o ID do contato
             // await supabase.from('guests').update({ whatsapp_contact_id: contact.id }).eq('id', guest.id);
          }
        }

        // 2. Salvar Mensagem
        const { data: savedMsg } = await supabase
          .from('whatsapp_messages')
          .insert({
            hotel_id: hotelId,
            contact_id: contact.id,
            direction: 'in',
            message: text,
            status: 'received',
            raw_payload: message,
            timestamp: new Date(message.timestamp * 1000)
          })
          .select()
          .single();

        // 3. Atualizar/Criar Chat (Resumo)
        await supabase.from('whatsapp_chats').upsert({
            hotel_id: hotelId,
            contact_id: contact.id,
            last_message: text,
            last_message_at: new Date(),
            // Incrementa unread_count (precisa de uma function RPC idealmente, mas aqui faremos simples)
        }, { onConflict: 'hotel_id, contact_id' });

        // 4. Emitir Socket
        io.to(`session:${sessionKey}`).emit('message', {
          sessionKey,
          chatId: contact.id, // Usando contact_id como identificador do chat
          message: savedMsg
        });

      } catch (err) {
        console.error('Erro ao processar mensagem:', err);
      }
    });

  } catch (error) {
    console.error(`Erro ao criar sessão ${sessionKey}:`, error);
    await supabase.from('whatsapp_sessions').update({ status: 'ERROR' }).eq('id', sessionKey);
  }
};

// --- Endpoints REST ---

// Iniciar Sessão
app.post('/whatsapp/start-session', authMiddleware, async (req, res) => {
  const { hotel_id, session_name } = req.body;
  
  if (!hotel_id) return res.status(400).json({ error: 'hotel_id required' });

  // Usar hotel_id como sessionKey para simplificar (1 sessão por hotel)
  const sessionKey = hotel_id; 

  if (sessions[sessionKey]) {
    return res.json({ status: 'ALREADY_RUNNING', sessionKey });
  }

  // Registra intenção no banco
  await supabase.from('whatsapp_sessions').upsert({
    id: sessionKey,
    hotel_id,
    session_name: session_name || 'Sessão Principal',
    status: 'STARTING'
  });

  // Inicia Venom async
  startVenomSession(sessionKey, hotel_id);

  res.json({ status: 'STARTING', sessionKey });
});

// Enviar Mensagem
app.post('/whatsapp/send', authMiddleware, async (req, res) => {
  const { sessionKey, toWaId, text, chatId } = req.body; // toWaId = telefone limpo (551199...)

  const session = sessions[sessionKey];
  if (!session || !session.client) {
    return res.status(404).json({ error: 'Session not active' });
  }

  try {
    const formattedPhone = normalizePhone(toWaId);
    
    // Envia pelo Venom
    const result = await session.client.sendText(formattedPhone, text);

    // Salva no Banco
    const { data: savedMsg } = await supabase
      .from('whatsapp_messages')
      .insert({
        hotel_id: session.hotelId,
        contact_id: chatId, // ID do contato no nosso banco
        direction: 'out',
        message: text,
        status: 'sent',
        timestamp: new Date()
      })
      .select()
      .single();

    // Atualiza Chat
    await supabase.from('whatsapp_chats').upsert({
        hotel_id: session.hotelId,
        contact_id: chatId,
        last_message: text,
        last_message_at: new Date()
    }, { onConflict: 'hotel_id, contact_id' });

    res.json({ success: true, messageId: result.to._serialized, dbMessage: savedMsg });

  } catch (error) {
    console.error('Erro ao enviar:', error);
    res.status(500).json({ error: error.message });
  }
});

// Listar Mensagens
app.get('/whatsapp/messages/:chatId', authMiddleware, async (req, res) => {
  const { chatId } = req.params;
  const { page = 0, limit = 50 } = req.query;

  const { data, error } = await supabase
    .from('whatsapp_messages')
    .select('*')
    .eq('contact_id', chatId)
    .order('timestamp', { ascending: false })
    .range(page * limit, (page + 1) * limit - 1);

  if (error) return res.status(500).json({ error });
  
  // Inverte para mostrar cronologicamente no front
  res.json(data.reverse());
});

// Listar Sessões
app.get('/whatsapp/sessions', authMiddleware, async (req, res) => {
  const { hotel_id } = req.query;
  const query = supabase.from('whatsapp_sessions').select('*');
  if (hotel_id) query.eq('hotel_id', hotel_id);
  
  const { data, error } = await query;
  if (error) return res.status(500).json({ error });
  res.json(data);
});

// Parar Sessão
app.post('/whatsapp/stop-session', authMiddleware, async (req, res) => {
  const { sessionKey } = req.body;
  const session = sessions[sessionKey];

  if (session && session.client) {
    await session.client.close();
    delete sessions[sessionKey];
  }

  await supabase.from('whatsapp_sessions').update({ status: 'DISCONNECTED' }).eq('id', sessionKey);
  res.json({ success: true });
});

// --- Socket.io Handlers ---
io.on('connection', (socket) => {
  console.log('Socket conectado:', socket.id);

  socket.on('join-session', ({ sessionKey }) => {
    socket.join(`session:${sessionKey}`);
    console.log(`Socket ${socket.id} entrou na sala session:${sessionKey}`);
  });

  socket.on('disconnect', () => {
    console.log('Socket desconectado:', socket.id);
  });
});

// --- Inicialização ---
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`WhatsApp Service rodando na porta ${PORT}`);
  
  // Recuperar sessões ativas do banco ao reiniciar (Opcional para produção)
  // recoverSessions();
});
