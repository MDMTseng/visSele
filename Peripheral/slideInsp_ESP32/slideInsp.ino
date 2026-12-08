
#include "main.hpp"
#include "fw_version.h"   // FW_GIT_HASH / FW_BUILD_TIME, generated at build time


#include <Data_Layer_Protocol.hpp>
#include <ArduinoJson.h>
#define __PRT_D_(fmt,...) //djrl.dbg_printf("%04d %.*s:d " fmt,__LINE__,PRT_FUNC_LEN,__func__ , ##__VA_ARGS__)
// #define __PRT_I_(...) Serial.printf("I:" __VA_ARGS__)
#define __PRT_I_(fmt,...) djrl.dbg_printf("%04d %.*s:i " fmt,__LINE__,PRT_FUNC_LEN,__func__ , ##__VA_ARGS__)

// --- RX debug -------------------------------------------------------------
// Print every byte received on UART0 as hex, plus a boot banner. NOTE: this
// shares the protocol UART, so it corrupts the binary stream visSele expects --
// use it with a plain serial monitor (pio device monitor -b 230400), NOT with
// visSele connected. A repeating "[BOOT]" line means the ESP32 is crash-looping
// (the panic backtrace prints to this same UART right before the reboot).
// Keep this 0 for production -- the hex dump corrupts the binary protocol.
#define SLIDE_DBG_RX 0

// Potentiometer is connected to GPIO 34 (Analog ADC1_CH6)
int O_CameraPin = 33;
int O_BackLight = 32;
int O_EM_STOP = 25;
int O_BK_PIN = 26;



int I_gate1Pin = 17;


// WHAT pinMode THE GATE INPUT IS ACTUALLY ON.
//
// set_setup accepts "I_gate1Pin_MODE" and passes it straight to pinMode()
// without keeping it, so the value could be WRITTEN and never read back --
// get_setup did not report it, and neither does the pin. A setting that cannot
// be read is a setting nobody can verify, which is the whole reason this
// machine's panel exists.
//
// Assigned at every pinMode() call on this pin, not just in set_setup, so it
// reports what the pin is on rather than what was last asked for: the gate
// sense object's constructor and setup() both set it, and they disagree
// (PULLDOWN vs PULLUP) -- whichever ran last is the truth, and this follows it.
int g_I_gate1Pin_MODE = INPUT_PULLUP;

// Put an output at its INACTIVE level, whatever "inactive" means for it.
//
// Every place that touches an output pin outside the firing path wants this
// and nowhere had it: boot left the pins at the output register's default 0,
// which is "off" only on an active-HIGH machine. On an active-low one the
// board came up with its outputs energised and nothing said so.
//
// pinMode as well as the level, because the pin may be one that has never
// been an output -- see the backup channel below.
static inline void driveInactive(int pin, bool activeHigh)
{
  pinMode(pin, OUTPUT);
  digitalWrite(pin, activeHigh ? LOW : HIGH);
}

bool O_CameraPin_ON=true;
bool O_BackLight_ON=true;
bool O_EM_STOP_ON=true;
bool I_gate1Pin_ON=true;

// twoGateSense tGS;
int g_cam_trig_delay=85;//from object detected how long to trigger camera
int g_flash_trig_delay=80;//from object detected how long to flash
int g_flash_time=100;//flash how long

int g_pulse_sep_min=100;//minimum distance between two pulses 
int g_pulse_width_min=0;//single pulse max width
int g_pulse_width_max=800;//single pulse min width
int g_pulse_debounce_high=1;//how long to keep high to register as high
int g_pulse_debounce_low=5;;//how long to keep low to register as low


void genMachineSetup(JsonDocument &jdoc)
{

  jdoc["cam_trig_delay"]=g_cam_trig_delay;
  jdoc["flash_trig_delay"]=g_flash_trig_delay;
  jdoc["flash_time"]=g_flash_time;
  jdoc["pulse_sep_min"]=g_pulse_sep_min;
  jdoc["pulse_width_min"]=g_pulse_width_min;
  jdoc["pulse_width_max"]=g_pulse_width_max;
  jdoc["pulse_debounce_high"]=g_pulse_debounce_high;
  jdoc["pulse_debounce_low"]=g_pulse_debounce_low;

  jdoc["O_CameraPin_ON"]=O_CameraPin_ON;
  jdoc["O_BackLight_ON"]=O_BackLight_ON;
  jdoc["O_EM_STOP_ON"]=O_EM_STOP_ON;
  jdoc["I_gate1Pin_ON"]=I_gate1Pin_ON;

  // THE PIN NUMBERS, which set_setup has always accepted and get_setup never
  // returned. Five keys could be written and not read: the three output pins,
  // the gate input pin, and its pinMode. So an operator could point the
  // backlight at a different GPIO and have nothing anywhere confirm it -- the
  // panel would still show the old wiring, because the panel shows what
  // get_setup says.
  //
  // A value the UI displays has to BE the value in effect. These are reported
  // for the same reason the polarities above are.
  jdoc["O_CameraPin_PIN"]=O_CameraPin;
  jdoc["O_BackLight_PIN"]=O_BackLight;
  jdoc["O_EM_STOP_PIN"]=O_EM_STOP;
  jdoc["I_gate1Pin_PIN"]=I_gate1Pin;
  jdoc["I_gate1Pin_MODE"]=g_I_gate1Pin_MODE;

}

#define JSON_SETIF_ABLE(tarVar,jsonObj,key) \
  {if(jsonObj[key].is<typeof(tarVar)>()  ) tarVar=jsonObj[key];}


#define JSON_SETIF_ABLE_CMD(tarVar,jsonObj,key,CMD) \
  {if(jsonObj[key].is<typeof(tarVar)>()  ) {tarVar=jsonObj[key]; CMD}}



void setMachineSetup(JsonDocument &jdoc)
{
  JSON_SETIF_ABLE(g_cam_trig_delay,jdoc,"cam_trig_delay");
  JSON_SETIF_ABLE(g_flash_trig_delay,jdoc,"flash_trig_delay");
  JSON_SETIF_ABLE(g_flash_time,jdoc,"flash_time");
  JSON_SETIF_ABLE(g_pulse_sep_min,jdoc,"pulse_sep_min");
  JSON_SETIF_ABLE(g_pulse_width_min,jdoc,"pulse_width_min");
  JSON_SETIF_ABLE(g_pulse_width_max,jdoc,"pulse_width_max");
  JSON_SETIF_ABLE(g_pulse_debounce_high,jdoc,"pulse_debounce_high");
  JSON_SETIF_ABLE(g_pulse_debounce_low,jdoc,"pulse_debounce_low");
  JSON_SETIF_ABLE(g_cam_trig_delay,jdoc,"cam_trig_delay");


  // MOVING A SIGNAL TO ANOTHER PIN HAS TO MOVE IT, and changing what "on"
  // means has to be applied to the pin.
  //
  // These were plain assignments. Two consequences, and the second is the
  // expensive one:
  //
  //   * the new pin was never pinMode'd, so moving a signal to a pin that
  //     happened not to be an output ALREADY did nothing at all, silently --
  //     digitalWrite on a non-output ESP32 pin is a no-op and reports nothing.
  //     That is the backup channel's entire purpose failing at the moment it
  //     is needed, which is the worst time to find out.
  //   * the pin left behind kept whatever level it was last driven to, so a
  //     channel abandoned while asserted stayed asserted.
  //
  // Only on an actual CHANGE. set_setup is pushed on every connect, and
  // re-driving the outputs unconditionally would switch off a backlight that
  // BL_ON had deliberately turned on.
  {
    const bool camOnPre = O_CameraPin_ON, blOnPre = O_BackLight_ON, emOnPre = O_EM_STOP_ON;
    JSON_SETIF_ABLE(O_CameraPin_ON,jdoc,"O_CameraPin_ON");
    JSON_SETIF_ABLE(O_BackLight_ON,jdoc,"O_BackLight_ON");
    JSON_SETIF_ABLE(O_EM_STOP_ON,jdoc,"O_EM_STOP_ON");

    const int camPre = O_CameraPin, blPre = O_BackLight, emPre = O_EM_STOP;
    JSON_SETIF_ABLE(O_BackLight,jdoc,"O_BackLight_PIN");
    JSON_SETIF_ABLE(O_CameraPin,jdoc,"O_CameraPin_PIN");
    JSON_SETIF_ABLE(O_EM_STOP,jdoc,"O_EM_STOP_PIN");

    // Polarity flipped: the physical level that means "off" flipped with it,
    // so a pin left alone is now ON. Re-assert off.
    if(O_CameraPin_ON!=camOnPre) driveInactive(O_CameraPin, O_CameraPin_ON);
    if(O_BackLight_ON!=blOnPre)  driveInactive(O_BackLight, O_BackLight_ON);
    if(O_EM_STOP_ON  !=emOnPre)  driveInactive(O_EM_STOP,   O_EM_STOP_ON);

    // Pin moved: turn the old one off, make the new one an output and off.
    if(O_CameraPin!=camPre){ driveInactive(camPre, O_CameraPin_ON); driveInactive(O_CameraPin, O_CameraPin_ON); }
    if(O_BackLight!=blPre) { driveInactive(blPre,  O_BackLight_ON); driveInactive(O_BackLight, O_BackLight_ON); }
    if(O_EM_STOP  !=emPre) { driveInactive(emPre,  O_EM_STOP_ON);   driveInactive(O_EM_STOP,   O_EM_STOP_ON); }
  }


  JSON_SETIF_ABLE(I_gate1Pin,jdoc,"I_gate1Pin_PIN");

  
  JSON_SETIF_ABLE(I_gate1Pin_ON,jdoc,"I_gate1Pin_ON");

  {
    int pinM=-1;
    JSON_SETIF_ABLE(pinM,jdoc,"I_gate1Pin_MODE");
    if(pinM!=-1)
    {
      
      pinMode(I_gate1Pin, pinM);
      g_I_gate1Pin_MODE = pinM;
      // #define INPUT             0x01
      // #define OUTPUT            0x03 
      // #define PULLUP            0x04
      // #define INPUT_PULLUP      0x05
      // #define PULLDOWN          0x08
      // #define INPUT_PULLDOWN    0x09
      // #define OPEN_DRAIN        0x10
      // #define OUTPUT_OPEN_DRAIN 0x12
      // #define ANALOG            0xC0
    }
  }


}







hw_timer_t *timer = NULL;
#define S_ARR_LEN(arr) (sizeof(arr) / sizeof(arr[0]))


#define TRACKING_LEN 10






class oneGateSense
{
public:

  unsigned long skipPulseCount = 0;
  // WHAT THE SENSOR IS DOING, countable.
  //
  // skipPulseCount already existed and was only ever printed to a debug
  // serial nobody can read while the core owns the port. These two complete
  // the picture, because the three outcomes answer different questions during
  // a bring-up: accepted = the machine saw a part and fired; width_ng = the
  // sensor triggered but the pulse was outside pulse_width_min/max, so the
  // part or the threshold is wrong; skip = it came too soon after the last
  // one (pulse_sep_min), so two parts were read as one.
  //
  // Without them, "the sensor is not working" and "the sensor works and the
  // filter is rejecting everything" look identical from outside the box.
  unsigned long acceptPulseCount = 0;
  unsigned long widthNgPulseCount = 0;
  uint32_t preAcceptedPulse=0;
  typedef struct GateInfo
  {
    uint32_t start_pulse;
    uint32_t end_pulse;
    uint32_t mid_pulse;
    uint16_t debunce;
    uint8_t cur_Sense;
    uint8_t pin;
    enum gateState
    {
      INIT = -1,
      NORMAL = 0,
      POS_EDGE = 1,
      NEG_EDGE_OK = 2,
      NEG_EDGE_NG = 3,
    } state;
  } GateInfo;

  typedef struct pipeLineInfo
  {
    uint32_t gate_pulse;
    uint32_t s_pulse;
    uint32_t e_pulse;
    uint32_t pulse_width;
    int8_t stage;
    int8_t sent_stage;
    int8_t notifMark;
    int16_t insp_status;
  } pipeLineInfo;

  struct ACT_INFO
  {
    // pipeLineInfo *src;
    int info;
    uint32_t targetPulse;
  };

  struct ACT_SCH
  {
    RingBuf_Static<ACT_INFO, TRACKING_LEN>
        ACT_BACKLight1H,
        ACT_BACKLight1L;

    RingBuf_Static<ACT_INFO, (TRACKING_LEN * 2)>
        ACT_CAM1;
  } act_S;

  GateInfo g1 = {0};
  oneGateSense()
  {

    pinMode(I_gate1Pin, INPUT_PULLDOWN);
    g_I_gate1Pin_MODE = INPUT_PULLDOWN;
    g1.pin = I_gate1Pin;
    g1.state = GateInfo::INIT;
  }

#define ACT_PUSH_TASK(rb, plinfo, pulseOffset, _info, cusCode_task) \
  {                                                                 \
    ACT_INFO *task;                                                 \
    task = (rb).getHead();                                          \
    if (task)                                                       \
    {                                                               \
      task->targetPulse = plinfo->gate_pulse + pulseOffset;         \
      task->info = _info;                                           \
      cusCode_task(rb).pushHead();                                  \
    }                                                               \
  }

#define ACT_TRY_RUN_TASK(act_rb, cur_pulse, cmd_task) \
  {                                                   \
    ACT_INFO *task = act_rb.getTail();                \
    if (task)                                         \
    {                                                 \
      int32_t __diff = task->targetPulse - cur_pulse; \
      if (__diff <= 0)                                \
      {                                               \
        cmd_task                                      \
            act_rb.consumeTail();                     \
      }                                               \
    }                                                 \
  }

  void timerGateSensingRun(uint32_t cur_tick)
  {
    task_gateSensing(&g1,cur_tick);

    if (g1.state == GateInfo::NEG_EDGE_OK)
    {
      pipeLineInfo plInfo;

      {
        plInfo.e_pulse = g1.end_pulse;
        plInfo.s_pulse = g1.start_pulse;
        plInfo.gate_pulse = g1.mid_pulse;
        plInfo.pulse_width = g1.start_pulse - g1.end_pulse;

        uint32_t diff = plInfo.gate_pulse-preAcceptedPulse;
        bool accpeted=diff>g_pulse_sep_min;
        if(accpeted)
        {
          acceptPulseCount++;
          preAcceptedPulse=plInfo.gate_pulse;
          uint32_t targetOffset=1;//;
          int flashOffset=g_flash_trig_delay;//esp:150(10us?)
          int _g_flash_time=g_flash_time;

          int _g_cam_trig_delay=g_cam_trig_delay;//esp:150(10us?)
          int _cam_trig_keep=100;

          

          ACT_PUSH_TASK(act_S.ACT_BACKLight1H, (&plInfo), flashOffset+             targetOffset, 0, );
          ACT_PUSH_TASK(act_S.ACT_BACKLight1L, (&plInfo), flashOffset+_g_flash_time+ targetOffset, 0,);

          ACT_PUSH_TASK(act_S.ACT_CAM1, (&plInfo),  _g_cam_trig_delay+               targetOffset, 1, );//cam trig on
          ACT_PUSH_TASK(act_S.ACT_CAM1, (&plInfo),  _g_cam_trig_delay+_cam_trig_keep+targetOffset, 2, );//cam trig off

        }
        else
        {
          skipPulseCount++;
          __PRT_D_("skip:%d  \n", skipPulseCount);
        }

        // __PRT_D_("pulseAdd objTrack.s:%d  \n", objTrack.size());


      }
    
    }
  }

  uint32_t _timerCount = 0;
  void timerRun()
  {
    _timerCount++;
    int subTick = (_timerCount & 0b11);
    if (subTick == 0)
    {
      timerGateSensingRun(_timerCount);
    }
    else if (subTick == 1)
    {
    }

    {

      ACT_TRY_RUN_TASK(
          act_S.ACT_CAM1, _timerCount,
          // __PRT_D_("ACT_CAM1:%d\n", task->info);
          if (task->info == 1) {
            digitalWrite(O_CameraPin, O_CameraPin_ON);
          } else if (task->info == 2) {
            digitalWrite(O_CameraPin, !O_CameraPin_ON);
          });

      ACT_TRY_RUN_TASK(act_S.ACT_BACKLight1H, _timerCount,
                       digitalWrite(O_BackLight, O_BackLight_ON););

      ACT_TRY_RUN_TASK(act_S.ACT_BACKLight1L, _timerCount,
                       digitalWrite(O_BackLight, !O_BackLight_ON););
    }
  }

  //example Set: 
  //H_THRES 4 
  //L_THRES 8
  //
  //                    V the H signal is too short 
  //raw        0000011111100111111111111000000000000000000111000000 note: H234v-> H state pass. H23x->H state debounce
  //                H234v L2x           L2345678v         H23x      note: L2x  -> H state too short.
  //debounce   0000000001111111111111111111111111000000000000000000 
  //                <H4-                <---L8---                    note: offset time according to HL debounce length 
  //offset     0000011111111111111111111000000000000000000000000000  
  //                |---Width--(20)----|
  //                ^start_pulse       ^end_pulse
  //  The width will need to pass the width filter to determin the final acceptance of this pulse
  
  void task_gateSensing(GateInfo *ginfo,uint32_t cur_tick)
  {
    //(perRevPulseCount/50)
    uint8_t new_Sense = digitalRead(ginfo->pin)==I_gate1Pin_ON;
    
    if (ginfo->state == GateInfo::INIT)
    {
      if (!new_Sense)
      {
        ginfo->debunce = g_pulse_debounce_high;
        ginfo->cur_Sense = new_Sense;
        ginfo->start_pulse = cur_tick;
        ginfo->state = GateInfo::NORMAL; //wait for first low
      }
      return;
    }

    bool flip = false;

    if (ginfo->cur_Sense)
    {                 //H
      if (!new_Sense) //L
      {
        ginfo->debunce--;
        if (ginfo->debunce == 0)
        {
          flip = true;
          ginfo->end_pulse = cur_tick - g_pulse_debounce_low;
          ginfo->debunce = g_pulse_debounce_high;
        }
      }
      else
      {
        ginfo->debunce = g_pulse_debounce_low;
      }
    }
    else
    {                //L cur_Sense
      if (new_Sense) //H
      {
        ginfo->debunce--;
        if (ginfo->debunce == 0)
        {
          flip = true;
          ginfo->start_pulse = cur_tick - g_pulse_debounce_high;
          ginfo->debunce = g_pulse_debounce_low;
        }
      }
      else
      {
        ginfo->debunce = g_pulse_debounce_high;
      }
    }

    ginfo->state = GateInfo::NORMAL;

    if (flip)
    {

      if (!new_Sense)
      { //a pulse is completed
        ginfo->state = GateInfo::NEG_EDGE_NG;
        uint32_t diff = ginfo->end_pulse - ginfo->start_pulse;
        ginfo->mid_pulse = ginfo->end_pulse;//ginfo->start_pulse + (diff >> 1);
        if (diff > g_pulse_width_min && diff < g_pulse_width_max)
        {

          // __PRT_D_("OK_");
          ginfo->state = GateInfo::NEG_EDGE_OK;
        }
        else
        {
          widthNgPulseCount++;
          //skip the pulse : the pulse width is not in the valid range
          //this might be caused by too large object > typ:2cm
          //or there are multiple objects too close to each other
          //control by   g_pulse_width_min,g_pulse_width_max,
          //also effected g_pulse_debounce_low,g_pulse_debounce_high(these two are to control what is a complete pulse high time, low time)
        }
      }
      else
      {
        ginfo->state = GateInfo::POS_EDGE;
      }

      ginfo->cur_Sense = new_Sense;
    }
  }

  void mainLoop()
  {
  }
};



oneGateSense oGS;

void IRAM_ATTR onTimer()
{
  oGS.timerRun();
}
void setup()
{

  // ALL FOUR ISOLATED OUTPUTS, OFF, BEFORE ANYTHING ELSE RUNS.
  //
  // The board's four isolated channels are GPIO 33/32/25/26 (U$4.X1..X4 on the
  // schematic, out to JP1). 26 is the spare, kept against one of the other
  // three losing its driver -- the pin numbers are settable, so a dead channel
  // is a wiring change and a number, not a new board.
  //
  // Driven rather than left floating: a floating isolator input does not have
  // a defined output, and "off" is the only safe thing to assert on a machine
  // that has not been told anything yet. The spare has no polarity key of its
  // own; it takes the one belonging to whatever signal gets moved onto it.
  driveInactive(O_CameraPin, O_CameraPin_ON);
  driveInactive(O_BackLight, O_BackLight_ON);
  driveInactive(O_EM_STOP,   O_EM_STOP_ON);
  driveInactive(O_BK_PIN,    true);
  
  pinMode(I_gate1Pin, INPUT_PULLUP);
  g_I_gate1Pin_MODE = INPUT_PULLUP;
  // Serial.begin(921600);
  // Enlarge the UART RX ring (default 256 B) BEFORE begin() so a burst from the
  // host isn't dropped while loop() is momentarily busy. 80-byte inspRep msgs ->
  // 2 KB is ~25 messages of headroom. Also give TX a buffer so Serial.write()
  // doesn't block the loop waiting on the UART FIFO when sending responses.
  Serial.setRxBufferSize(2048);
  Serial.setTxBufferSize(2048);
  Serial.begin(230400);
#if SLIDE_DBG_RX
  delay(50);
  Serial.printf("\r\n[BOOT] slideInsp up  rx=2048 tx=2048 baud=230400\r\n");
#endif


  while(0)
  {
      
    delay(200);
    digitalWrite(O_CameraPin, 0);
    digitalWrite(O_BackLight, 0);
    
    delay(200);
    digitalWrite(O_CameraPin, 1);
    digitalWrite(O_BackLight, 1);
    __PRT_D_("OK_ g:%d\n",digitalRead(I_gate1Pin));
  }
  // // setup_comm();
  timer = timerBegin(0, 80, true);
  timerAttachInterrupt(timer, &onTimer, true);
  timerAlarmWrite(timer, 100, true);
  timerAlarmEnable(timer);

  // NO BOOT LAMP.
  //
  // This used to raise the backlight AND the camera trigger, hold both for
  // delay(3000), then lower them. Three separate problems: it asserted the
  // CAMERA TRIGGER for three seconds on every power-up, which the camera is
  // entitled to act on; it used literal 1/0 and so inverted itself on an
  // active-low machine, ending boot with both outputs ON and staying there;
  // and the 3s delay blocked loop() while the UART was already open, so a host
  // that started talking -- the core reconnecting right after a flash -- piled
  // up in a 2 KB buffer against a board that was not reading it.
  //
  // The outputs are set inactive at the top of setup() and that is the whole
  // of what boot should do to them (CT 2026-12-08).
}



StaticJsonDocument <1024>doc;
StaticJsonDocument  <1024>retdoc;

class MData_uInsp:public Data_JsonRaw_Layer
{
  
  public:
  MData_uInsp():Data_JsonRaw_Layer()// throw(std::runtime_error)
  {
    sprintf(peerVERSION,"");
  }
  int recv_RESET()
  {
    // MUST return: this is a non-void function. Falling off the end is UB and
    // GCC emits an illegal instruction here -> any error/RESET path (i.e. any
    // garbage input) jumped into it and crashed the ESP32. Return explicitly.
    return 0;
  }
  int recv_ERROR(ERROR_TYPE errorcode)
  {
    return 0;
  }

  int recv_jsonRaw_data(uint8_t *raw,int rawL,uint8_t opcode){
    
    if(opcode==1 )
    {
      doc.clear();
      retdoc.clear();
      DeserializationError error = deserializeJson(doc, raw);
      bool rspAck=false;
      bool doRsp=false;

      // Garbage / partial frames can reach here and NOT be valid JSON, or be
      // valid JSON without a string "type". Either way doc["type"] is NULL and
      // the strcmp() below would null-deref and crash the firmware (observed:
      // any garbage burst reboots the ESP32). Bail out safely instead.
      if(error)
      {
        return 0;
      }
      const char* type = doc["type"];
      // const char* id = doc["id"];
      if(type==NULL)
      {
        return 0;
      }
      if(strcmp(type,"RESET")==0)
      {
        return msg_printf("RESET_OK","");
      }
      else if(strcmp(type,"ask_JsonRaw_version")==0)
      {
        
        const char* _version = doc["version"];
        strcpy(peerVERSION,_version);
        return this->rsp_JsonRaw_version();
      }
      else if(strcmp(type,"rsp_JsonRaw_version")==0)
      {
        const char* _version = doc["version"];
        strcpy(peerVERSION,_version);
        return 0;
      }
      else if(strcmp(type,"PING")==0)
      {
        retdoc["type"]="PONG"; 
        doRsp=rspAck=true;
      }
      // WHICH IMAGE IS ON THIS CHIP -- askable, because nothing else asks.
      //
      // The git hash and build time also ride in the JsonRaw version
      // handshake, but that handshake is DEAD on both sides: this firmware
      // never calls ask_JsonRaw_version(), and the core's call is commented
      // out. Data in a message nobody sends answers no questions.
      //
      // Same name and same shape as uInspESP32's, so one host, one panel and
      // one tool can ask either board without knowing which it is talking to.
      //
      // Deliberately NOT the hand-maintained VERSION ("0.0.1", unchanged since
      // 2021): that is the PROTOCOL. These name the IMAGE, and a "-dirty"
      // suffix means it is not the commit it claims.
      else if(strcmp(type,"get_fw_version")==0)
      {
        retdoc["type"]="fw_version";
        // "rev", not "ver": get_setup already answers "ver" with the PROTOCOL
        // version out of Data_Layer_Protocol.hpp, and the two must not collide.
        retdoc["rev"]=FW_VERSION;
        retdoc["git"]=FW_GIT_HASH;
        retdoc["build"]=FW_BUILD_TIME;
        doRsp=rspAck=true;
      }
      // IS THE SENSOR SEEING ANYTHING, AND ARE THE OUTPUTS MOVING.
      //
      // Until this existed there was no answer from outside the box. Setting
      // a machine up, "the gate sensor is not working" and "the sensor works
      // and the width filter rejects every pulse" presented identically: no
      // parts, no triggers, nothing said. The only instrument was a meter on
      // the pin.
      //
      // Everything here is READ ONLY and already exists -- three counters and
      // four pin levels. It starts nothing, changes nothing, and is safe to
      // poll while the machine runs.
      //
      // di/do are read with digitalRead on the real pins rather than from the
      // variables that drove them: a variable says what was ASKED for, the pad
      // says what is there, and the whole point is to find wiring that
      // disagrees with the configuration.
      else if(strcmp(type,"get_running_stat")==0)
      {
        retdoc["type"]="running_stat";
        retdoc["up_ms"]=(uint32_t)millis();

        JsonObject g=retdoc.createNestedObject("gate");
        g["accept"]=oGS.acceptPulseCount;     // saw a part, fired the camera
        g["width_ng"]=oGS.widthNgPulseCount;  // pulse outside pulse_width_min/max
        g["skip"]=oGS.skipPulseCount;         // closer than pulse_sep_min to the last
        g["state"]=(int)oGS.g1.state;
        g["last_pulse"]=oGS.preAcceptedPulse;

        // The gate input, raw and as the configuration reads it. Both, because
        // a polarity set the wrong way round is exactly the fault this is for,
        // and it is invisible if only the interpreted value is shown.
        int gateRaw=digitalRead(I_gate1Pin);
        JsonObject di=retdoc.createNestedObject("di");
        di["gate1"]=gateRaw;
        di["gate1_active"]=(gateRaw==(I_gate1Pin_ON?1:0));

        JsonObject dout=retdoc.createNestedObject("do");
        dout["cam"]=digitalRead(O_CameraPin);
        dout["backlight"]=digitalRead(O_BackLight);
        dout["em_stop"]=digitalRead(O_EM_STOP);

        doRsp=rspAck=true;
      }
      else if(strcmp(type,"get_setup")==0)
      {

        retdoc["type"]="get_setup";
        retdoc["ver"]=VERSION;
        genMachineSetup(retdoc);

        
        doRsp=rspAck=true;

      }
      else if(strcmp(type,"set_setup")==0)
      {
        retdoc["type"]="set_setup";
        
        setMachineSetup(doc);
        doRsp=rspAck=true;

      }
      else if(strcmp(type,"PIN_CONF")==0)
      {
        
        if(doc["pin"].is<int>())
        {
          int pinNo = doc["pin"];

       
          if(doc["mode"].is<int>())
          {
            int mode= doc["mode"];//0:input 1:output 2:INPUT_PULLUP 3:INPUT_PULLDOWN
            switch(mode)
            {
              case 0:pinMode(pinNo, INPUT);break;
              case 1:pinMode(pinNo, OUTPUT);break;
              case 2:pinMode(pinNo, INPUT_PULLUP);break;
              case 3:pinMode(pinNo, INPUT_PULLDOWN);break;
            }
          }
          else if(doc["output"].is<int>())
          {
            int output= doc["output"];//0:input 1:output 2:INPUT_PULLUP 3:INPUT_PULLDOWN
            switch(output)
            {
              case -2://analog
              {
                int value=analogRead(pinNo);
                
                retdoc["type"]="PIN_INFO";
                retdoc["value"]=value;
                doRsp=rspAck=true;

                break;
              }
              case -1://digital
              {
                int value=digitalRead(pinNo);
                
                retdoc["type"]="PIN_INFO";
                retdoc["value"]=value;
                doRsp=rspAck=true;
                break;
              }
              case 0:digitalWrite(pinNo, LOW);break;
              case 1:digitalWrite(pinNo, HIGH);break;
            }
          }
        }
        else
        {

        }
        


      
        // retdoc["type"]="DBG_PRT";
        // // retdoc["msg"]=doc;
        // retdoc["error"]=error.code();
        // retdoc["id"]=doc["id"];
        // uint8_t buff[300];
        // int slen=serializeJson(retdoc, (char*)buff,sizeof(buff));
        // send_json_string(0,buff,slen,0);
      }
      else if(strcmp(type,"BL_ON")==0)
      {
        digitalWrite(O_BackLight, O_BackLight_ON);
        doRsp=rspAck=true;

      }     
      else if(strcmp(type,"BL_OFF")==0)
      {
        digitalWrite(O_BackLight, !O_BackLight_ON);
        doRsp=rspAck=true;

      }
      else if(strcmp(type,"EM_STOP")==0)
      {
        int keep_ms=10;
        if(doc["keep_ms"].is<int>())
        {
          keep_ms=doc["keep_ms"];
        }
        digitalWrite(O_EM_STOP, O_EM_STOP_ON);
        delay(keep_ms);
        digitalWrite(O_EM_STOP, !O_EM_STOP_ON);

        doRsp=rspAck=true;

      }
      else if(strcmp(type,"EM_STOP_ON")==0)
      {
        digitalWrite(O_EM_STOP, O_EM_STOP_ON);
        doRsp=rspAck=true;

      }
      else if(strcmp(type,"EM_STOP_OFF")==0)
      {
        digitalWrite(O_EM_STOP, !O_EM_STOP_ON);
        doRsp=rspAck=true;

      }
      // THE PIN, not the polarity flag.
      //
      // This wrote to O_CameraPin_ON -- a bool whose value is 1 -- so every
      // one of these three writes went to GPIO 1, which on an ESP32 is U0TXD:
      // the serial line this very command arrived on. It never triggered the
      // camera, and it stamped on the link while failing to. The production
      // path a few hundred lines up has always had it right
      // (digitalWrite(O_CameraPin, O_CameraPin_ON)); only this manual one was
      // wrong, which is presumably why the button for it sat commented out in
      // the WebUI instead of being fixed.
      //
      // Timing left exactly as it was: 10ms low, 100ms asserted, low. It is a
      // bring-up shot, not the production trigger, and it blocks the loop for
      // ~110ms -- acceptable for a button a person presses on a stopped
      // machine, and the reason it is not something to call repeatedly.
      else if(strcmp(type,"Cam_Trigger")==0)
      {
        digitalWrite(O_CameraPin, !O_CameraPin_ON);
        delay(10);
        digitalWrite(O_CameraPin, O_CameraPin_ON);
        delay(100);
        digitalWrite(O_CameraPin, !O_CameraPin_ON);


        doRsp=rspAck=true;

      }
      else if(strcmp(type,"BYE")==0)
      {
        doRsp=rspAck=true;

      }


      if(doRsp)
      {
        retdoc["id"]=doc["id"];
        retdoc["ack"]=rspAck;
        
        uint8_t buff[700];
        int slen=serializeJson(retdoc, (char*)buff,sizeof(buff));
        send_json_string(0,buff,slen,0);
      }
    }


    return 0;


  }
  void connected(Data_Layer_IF* ch){}

  int send_data(int head_room,uint8_t *data,int len,int leg_room){
    Serial.write(data,len);
    return 0;
  }
  void disconnected(Data_Layer_IF* ch){}
  void DBGINFO()
  {
    
  }

  int close(){ return 0; }

  
  char dbgBuff[500];
  int dbg_printf(const char *fmt, ...)
  {
    char *str=dbgBuff;
    int restL=sizeof(dbgBuff);
    {//start head
      int len=sprintf(str,"{\"dbg\":\"");
      str+=len;
      restL-=len;

    }

    {
      va_list aptr;
      int ret;
      va_start(aptr, fmt);
      ret = vsnprintf (str, restL-10, fmt, aptr);
      va_end(aptr); 
      str+=ret;
      restL-=ret;


    }
    {//end
      int len=sprintf(str,"\"}");
      str+=len;
      restL-=len;
    }

    return send_json_string(0,(uint8_t*)dbgBuff,str-dbgBuff,0);
  }

  int msg_printf(const char *type,const char *fmt, ...)
  {
    char *str=dbgBuff;
    int restL=sizeof(dbgBuff);
    {//start head
      int len=sprintf(str,"{\"type\":\"%s\",\"data\":\"",type);
      str+=len;
      restL-=len;

    }

    {
      va_list aptr;
      int ret;
      va_start(aptr, fmt);
      ret = vsnprintf (str, restL-10, fmt, aptr);
      va_end(aptr); 
      str+=ret;
      restL-=ret;


    }
    {//end
      int len=sprintf(str,"\"}");
      str+=len;
      restL-=len;
    }

    return send_json_string(0,(uint8_t*)dbgBuff,str-dbgBuff,0);
  }
};





MData_uInsp djrl;
void loop()
{
  {
    // Drain the whole RX backlog each loop, not just one 50-byte chunk, so a
    // burst from the host clears in a single pass (flow control is off on the
    // host side now, so it can deliver bursts back-to-back).
    uint8_t recvBuf[256];
    while (Serial.available() > 0) {
      int recvLen = Serial.read(recvBuf,sizeof(recvBuf));
      if (recvLen <= 0) break;
#if SLIDE_DBG_RX
      Serial.printf("[RX %d]", recvLen);
      for (int i = 0; i < recvLen; i++) Serial.printf(" %02X", recvBuf[i]);
      Serial.print("\r\n");
#endif
      djrl.recv_data((uint8_t*)recvBuf,recvLen);
    }
  }
  oGS.mainLoop();
  // loop_comm();
  // delay(1000);
  
}
